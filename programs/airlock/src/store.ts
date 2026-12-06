// SQLite store for envelopes and adapter state.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { stateDir } from "./config";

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
  interaction_id      TEXT NOT NULL,
  decided_at          TEXT NOT NULL,
  record_hash         TEXT NOT NULL,
  status              TEXT NOT NULL           -- queued | delivered | closed (deny)
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id  TEXT NOT NULL,
  role        TEXT NOT NULL,   -- owner | intake
  content     TEXT NOT NULL,
  message_id  TEXT,            -- Discord message id, when known
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS results (
  approval_id TEXT PRIMARY KEY REFERENCES approvals(id),
  finished_at TEXT NOT NULL,
  note        TEXT NOT NULL    -- what the executor did, e.g. a PR link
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

  constructor(path: string = join(stateDir(), "airlock.db")) {
    this.db = new Database(path, { create: true });
    // The long-running bot and one-shot CLI commands share this file.
    // WAL lets readers and a writer coexist; the busy timeout stays well under
    // Discord's 3-second window for answering an interaction.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1000;");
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

  // --- single-instance lease ---------------------------------------------
  /**
   * Take or renew a named lease. Succeeds if nobody holds it, it's ours, or the
   * holder hasn't renewed within `ttlMs`. Works across containers sharing this
   * database file (PIDs don't, which is why this isn't a PID file).
   */
  acquireLease(name: string, holder: string, ttlMs: number): boolean {
    return this.db.transaction(() => {
      const key = `lease:${name}`;
      const cur = this.get(key);
      const nowMs = Date.now();
      if (cur) {
        const { holder: h, at } = JSON.parse(cur) as { holder: string; at: number };
        if (h !== holder && nowMs - at < ttlMs) return false;
      }
      this.set(key, JSON.stringify({ holder, at: nowMs }));
      return true;
    }).immediate();
  }

  /** Release a lease we hold (clean shutdown), so the next instance can start at once. */
  releaseLease(name: string, holder: string): void {
    const key = `lease:${name}`;
    const cur = this.get(key);
    if (cur && (JSON.parse(cur) as { holder: string }).holder === holder) {
      this.db.query("DELETE FROM kv WHERE key = ?").run(key);
    }
  }

  // --- intake chat history -------------------------------------------------
  addChatMessage(channelId: string, role: "owner" | "intake", content: string, messageId?: string): void {
    this.db
      .query("INSERT INTO chat_messages(channel_id, role, content, message_id, created_at) VALUES(?, ?, ?, ?, ?)")
      .run(channelId, role, content, messageId ?? null, now());
  }

  /** The last `n` messages of a channel, oldest first. */
  recentChat(channelId: string, n: number): { role: string; content: string; created_at: string }[] {
    return this.db
      .query<{ role: string; content: string; created_at: string }, [string, number]>(
        "SELECT role, content, created_at FROM (SELECT * FROM chat_messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id",
      )
      .all(channelId, n);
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

  /** Trusted events waiting for Verity (owner activity), oldest first. */
  inbox(): Envelope[] {
    return this.envelopes("trusted");
  }

  /** Mark one inbox item handled, exactly once. */
  ackInbox(id: string): boolean {
    return this.db.query("UPDATE envelopes SET status = 'acked' WHERE id = ? AND status = 'trusted'").run(id).changes === 1;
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

  // --- approval records (read side; writes live in approval.ts) ------------
  /** What the executor may consume: approved records not yet delivered. */
  approvedQueue(): ApprovalRow[] {
    return this.db
      .query<ApprovalRow, []>("SELECT * FROM approvals WHERE decision = 'approve' AND status = 'queued' ORDER BY decided_at")
      .all();
  }

  approvals(): ApprovalRow[] {
    return this.db.query<ApprovalRow, []>("SELECT * FROM approvals ORDER BY decided_at").all();
  }

  /** Executor reports a delivered item as finished, with a short note (e.g. a link). */
  finishApproved(id: string, note: string): boolean {
    return this.db.transaction(() => {
      const res = this.db
        .query("UPDATE approvals SET status = 'completed' WHERE id = ? AND decision = 'approve' AND status = 'delivered'")
        .run(id);
      if (res.changes !== 1) return false;
      this.db.query("INSERT INTO results(approval_id, finished_at, note) VALUES(?, ?, ?)").run(id, now(), note);
      return true;
    })();
  }

  /** Recent proposals with their decision and result, newest first — for the intake's status block. */
  recentActivity(n: number): {
    id: string;
    created_at: string;
    status: string;
    payload: string;
    decided_at: string | null;
    approval_status: string | null;
    note: string | null;
  }[] {
    return this.db
      .query<any, [number]>(
        `SELECT p.id, p.created_at, p.status, p.payload, a.decided_at, a.status AS approval_status, r.note
           FROM proposals p
           LEFT JOIN approvals a ON a.proposal_id = p.id
           LEFT JOIN results r ON r.approval_id = a.id
          ORDER BY p.created_at DESC LIMIT ?`,
      )
      .all(n);
  }

  /** Executor takes an approved item: marks it delivered exactly once. */
  takeApproved(id: string): ApprovalRow | null {
    const res = this.db
      .query("UPDATE approvals SET status = 'delivered' WHERE id = ? AND decision = 'approve' AND status = 'queued'")
      .run(id);
    if (res.changes !== 1) return null;
    return this.db.query<ApprovalRow, [string]>("SELECT * FROM approvals WHERE id = ?").get(id);
  }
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
  interaction_id: string;
  decided_at: string;
  record_hash: string;
  status: string;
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
