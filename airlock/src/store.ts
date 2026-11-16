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

  // --- envelopes ---------------------------------------------------------
  /** Insert an envelope; returns its id, or null if it was already stored. */
  addEnvelope(source: string, dedupeKey: string, provenance: object, content: object): string | null {
    const id = `${source}-${crypto.randomUUID()}`;
    const res = this.db
      .query(
        "INSERT OR IGNORE INTO envelopes(id, source, dedupe_key, received_at, provenance, content) VALUES(?, ?, ?, ?, ?, ?)",
      )
      .run(id, source, dedupeKey, now(), JSON.stringify(provenance), JSON.stringify(content));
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
}

function toEnvelope(r: Row): Envelope {
  return { ...r, provenance: JSON.parse(r.provenance), content: JSON.parse(r.content) };
}
