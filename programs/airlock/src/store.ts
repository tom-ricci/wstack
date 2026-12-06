// SQLite store: envelopes, proposals, asks, approval records and adapter state. It lives on
// airlock's own volume; nothing else mounts it.
import { Database } from "bun:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS envelopes (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL,
  dedupe_key  TEXT NOT NULL UNIQUE,
  received_at TEXT NOT NULL,
  provenance  TEXT NOT NULL,  -- JSON, written only by adapters (trusted)
  content     TEXT NOT NULL,  -- JSON, untrusted
  status      TEXT NOT NULL DEFAULT 'new'
);
CREATE TABLE IF NOT EXISTS proposals (
  id          TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id),
  created_at  TEXT NOT NULL,
  payload     TEXT NOT NULL,  -- canonical JSON of what would be approved
  hash        TEXT NOT NULL,  -- sha256 of payload
  status      TEXT NOT NULL DEFAULT 'pending'  -- pending | approved | denied
);
CREATE TABLE IF NOT EXISTS approvals (
  id                  TEXT PRIMARY KEY,
  proposal_id         TEXT NOT NULL UNIQUE REFERENCES proposals(id),
  decision            TEXT NOT NULL,          -- approve | deny
  proposal_hash       TEXT NOT NULL,
  summary_original    TEXT NOT NULL,
  prompt_final        TEXT,                   -- null for deny
  prompt_edited       INTEGER NOT NULL DEFAULT 0,
  decided_by_platform TEXT NOT NULL,
  decided_by_id       TEXT NOT NULL,
  ask_id              TEXT NOT NULL,          -- the office bot's ask the decision came from
  decided_at          TEXT NOT NULL,
  record_hash         TEXT NOT NULL,
  status              TEXT NOT NULL,          -- queued | sent | closed (deny)
  sent_at             TEXT                    -- when the post office took it for the agent
);
-- one card per proposal: the office bot's ask, and the hash it was asked for
CREATE TABLE IF NOT EXISTS asks (
  proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
  ask_id      TEXT NOT NULL UNIQUE,
  hash        TEXT NOT NULL,
  asked_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id    TEXT NOT NULL,
  role        TEXT NOT NULL,   -- owner | intake
  content     TEXT NOT NULL,
  dm_id       TEXT,            -- the relayed DM's id, when known
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface Envelope<P = Record<string, unknown>, C = Record<string, unknown>> {
  id: string;
  source: string;
  dedupe_key: string;
  received_at: string;
  provenance: P;
  content: C;
  status: string;
}

interface Row {
  id: string;
  source: string;
  dedupe_key: string;
  received_at: string;
  provenance: string;
  content: string;
  status: string;
}

export const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

export class Store {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    // The running program and one-shot CLI commands (kubectl exec) share this file.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  // --- key/value state ---------------------------------------------------
  get(key: string): string | null {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key);
    return row?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db
      .query("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  // --- intake chat history -------------------------------------------------
  addChatMessage(adminId: string, role: "owner" | "intake", content: string, dmId?: string): void {
    this.db
      .query("INSERT INTO chat_messages(admin_id, role, content, dm_id, created_at) VALUES(?, ?, ?, ?, ?)")
      .run(adminId, role, content, dmId ?? null, now());
  }

  // --- envelopes ---------------------------------------------------------
  /** Insert an envelope; returns its id, or null if it was already stored. */
  addEnvelope(source: string, dedupeKey: string, provenance: object, content: object, status = "new"): string | null {
    const id = `${source}-${crypto.randomUUID()}`;
    const res = this.db
      .query(
        "INSERT OR IGNORE INTO envelopes(id, source, dedupe_key, received_at, provenance, content, status) VALUES(?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, source, dedupeKey, now(), JSON.stringify(provenance), JSON.stringify(content), status);
    return res.changes > 0 ? id : null;
  }

  envelopes(status: string | null = "new"): Envelope[] {
    const rows = status
      ? this.db.query<Row, [string]>("SELECT * FROM envelopes WHERE status = ? ORDER BY received_at").all(status)
      : this.db.query<Row, []>("SELECT * FROM envelopes ORDER BY received_at").all();
    return rows.map(toEnvelope);
  }

  envelope(id: string): Envelope | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM envelopes WHERE id = ?").get(id);
    return row ? toEnvelope(row) : null;
  }

  /** Trusted events (an owner's own activity) not yet sent to the agent, oldest first. */
  inbox(): Envelope[] {
    return this.envelopes("trusted");
  }

  /** A trusted event was handed to the post office for the agent. */
  markInboxSent(id: string): boolean {
    return this.db.query("UPDATE envelopes SET status = 'sent' WHERE id = ? AND status = 'trusted'").run(id).changes === 1;
  }

  setEnvelopeStatus(id: string, status: string): void {
    this.db.query("UPDATE envelopes SET status = ? WHERE id = ?").run(status, id);
  }

  // --- proposals ---------------------------------------------------------
  addProposal(envelopeId: string, payload: string, hash: string): string {
    const id = `p-${crypto.randomUUID()}`;
    this.db
      .query("INSERT INTO proposals(id, envelope_id, created_at, payload, hash) VALUES(?, ?, ?, ?, ?)")
      .run(id, envelopeId, now(), payload, hash);
    return id;
  }

  proposals(status: string | null = "pending"): ProposalRow[] {
    return status
      ? this.db.query<ProposalRow, [string]>("SELECT * FROM proposals WHERE status = ? ORDER BY created_at").all(status)
      : this.db.query<ProposalRow, []>("SELECT * FROM proposals ORDER BY created_at").all();
  }

  proposal(id: string): ProposalRow | null {
    return this.db.query<ProposalRow, [string]>("SELECT * FROM proposals WHERE id = ?").get(id);
  }

  // --- asks (the office bot's cards) --------------------------------------
  /** Pending proposals that have no card yet. */
  unasked(): ProposalRow[] {
    return this.db
      .query<ProposalRow, []>(
        "SELECT p.* FROM proposals p LEFT JOIN asks k ON k.proposal_id = p.id WHERE p.status = 'pending' AND k.ask_id IS NULL ORDER BY p.created_at",
      )
      .all();
  }

  addAsk(proposalId: string, askId: string, hash: string): void {
    this.db
      .query("INSERT OR IGNORE INTO asks(proposal_id, ask_id, hash, asked_at) VALUES(?, ?, ?, ?)")
      .run(proposalId, askId, hash, now());
  }

  /** Cards still waiting for a decision. */
  openAsks(): AskRow[] {
    return this.db
      .query<AskRow, []>(
        "SELECT k.* FROM asks k JOIN proposals p ON p.id = k.proposal_id WHERE p.status = 'pending' ORDER BY k.asked_at",
      )
      .all();
  }

  // --- approval records (read side; writes live in approval.ts) ------------
  /** Approved work not yet handed to the post office for the agent. */
  approvedQueue(): ApprovalRow[] {
    return this.db
      .query<ApprovalRow, []>("SELECT * FROM approvals WHERE decision = 'approve' AND status = 'queued' ORDER BY decided_at")
      .all();
  }

  approvals(): ApprovalRow[] {
    return this.db.query<ApprovalRow, []>("SELECT * FROM approvals ORDER BY decided_at").all();
  }

  /** The post office took an approved item for the agent. */
  markSent(id: string): boolean {
    return (
      this.db
        .query("UPDATE approvals SET status = 'sent', sent_at = ? WHERE id = ? AND decision = 'approve' AND status = 'queued'")
        .run(now(), id).changes === 1
    );
  }

  /** Recent proposals with their decision, newest first — for the intake's status block. */
  recentActivity(n: number): {
    id: string;
    created_at: string;
    status: string;
    payload: string;
    decided_at: string | null;
    approval_status: string | null;
    sent_at: string | null;
  }[] {
    return this.db
      .query<any, [number]>(
        `SELECT p.id, p.created_at, p.status, p.payload, a.decided_at, a.status AS approval_status, a.sent_at
           FROM proposals p
           LEFT JOIN approvals a ON a.proposal_id = p.id
          ORDER BY p.created_at DESC LIMIT ?`,
      )
      .all(n);
  }
}

export interface AskRow {
  proposal_id: string;
  ask_id: string;
  hash: string;
  asked_at: string;
}

export interface ApprovalRow {
  id: string;
  proposal_id: string;
  decision: "approve" | "deny";
  proposal_hash: string;
  summary_original: string;
  prompt_final: string | null;
  prompt_edited: number;
  decided_by_platform: string;
  decided_by_id: string;
  ask_id: string;
  decided_at: string;
  record_hash: string;
  status: string;
  sent_at: string | null;
}

export interface ProposalRow {
  id: string;
  envelope_id: string;
  created_at: string;
  payload: string;
  hash: string;
  status: string;
}

function toEnvelope(r: Row): Envelope {
  return { ...r, provenance: JSON.parse(r.provenance), content: JSON.parse(r.content) };
}
