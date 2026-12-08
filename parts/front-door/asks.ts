/**
 * The server's records, in one SQLite file: keys (by hash), asks and their messages. Nothing in
 * here talks to the network.
 */

import { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import type { Ask, KeyInfo, Message, Role, Status } from './protocol.ts'

const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** n characters of the alphabet, uniformly (rejection sampling, so no letter is likelier). */
export function randomString(alphabet: string, n: number): string {
  const limit = 256 - (256 % alphabet.length)
  let out = ''
  while (out.length < n) {
    for (const byte of randomBytes(n * 2)) {
      if (byte < limit && out.length < n) out += alphabet[byte % alphabet.length]
    }
  }
  return out
}

export const newKey = () => `sbk_${randomString(ALPHANUM, 40)}`
export const newAskId = () => `sb-${randomString(LOWER, 8)}`
export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')

type KeyRow = { name: string; role: Role; created: string; hash: string }
type AskRow = { id: string; sender: string; recipient: string | null; created: string; link: string | null; thread: string | null }
type MessageRow = { seq: number; kind: 'question' | 'answer'; author: string; text: string; revision: number | null; at: string }

/** A key that comes from a file the host mounts (an agent's, the first admin's), not the API. */
export type FileKey = { name: string; role: Role; hash: string }

export class Store {
  readonly db: Database
  private fileKeys = new Map<string, FileKey>()

  constructor(path: string, fileKeys: FileKey[] = []) {
    this.db = new Database(path, { create: true, strict: true })
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS keys (
        hash TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL, created TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS asks (
        id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT, created TEXT NOT NULL,
        link TEXT, thread TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ask TEXT NOT NULL REFERENCES asks(id),
        kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL,
        revision INTEGER, at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_ask ON messages(ask, seq);
    `)
    for (const key of fileKeys) this.fileKeys.set(key.hash, key)
  }

  // keys

  /** Who a key belongs to, or null for an unknown or revoked one. */
  whoIs(key: string): { name: string; role: Role } | null {
    const hash = hashKey(key)
    const file = this.fileKeys.get(hash)
    if (file) return { name: file.name, role: file.role }
    const row = this.db.query<KeyRow, [string]>('SELECT * FROM keys WHERE hash = ?').get(hash)
    return row ? { name: row.name, role: row.role } : null
  }

  /** Makes a key and returns it: the only time it is ever seen. Names are unique. */
  addKey(name: string, role: Role, now = new Date()): string | null {
    if (this.nameTaken(name)) return null
    const key = newKey()
    this.db.query('INSERT INTO keys (hash, name, role, created) VALUES (?, ?, ?, ?)').run(hashKey(key), name, role, now.toISOString())
    return key
  }

  nameTaken(name: string): boolean {
    if ([...this.fileKeys.values()].some(k => k.name === name)) return true
    return this.db.query('SELECT 1 FROM keys WHERE name = ?').get(name) !== null
  }

  /** Revokes a key made through the API. A file key can only go by removing it from its file. */
  revokeKey(name: string): 'revoked' | 'file' | 'unknown' {
    if ([...this.fileKeys.values()].some(k => k.name === name)) return 'file'
    return this.db.query('DELETE FROM keys WHERE name = ?').run(name).changes > 0 ? 'revoked' : 'unknown'
  }

  listKeys(): KeyInfo[] {
    const fromFiles: KeyInfo[] = [...this.fileKeys.values()].map(k => ({ name: k.name, role: k.role, created: '', source: 'file' }))
    const fromApi = this.db.query<KeyRow, []>('SELECT * FROM keys ORDER BY created').all()
      .map((k): KeyInfo => ({ name: k.name, role: k.role, created: k.created, source: 'api' }))
    return [...fromFiles, ...fromApi]
  }

  // asks

  createAsk(id: string, from: string, to: string | undefined, text: string, now = new Date()): void {
    const at = now.toISOString()
    this.db.transaction(() => {
      this.db.query('INSERT INTO asks (id, sender, recipient, created) VALUES (?, ?, ?, ?)').run(id, from, to ?? null, at)
      this.addMessageRow(id, 'question', from, text, null, at)
    })()
  }

  /** Where the ask lives in Discord: the post's link, and its thread id for posting into it. */
  setPlace(id: string, link: string, thread: string): void {
    this.db.query('UPDATE asks SET link = ?, thread = ? WHERE id = ?').run(link, thread, id)
  }

  thread(id: string): string | null {
    return this.db.query<{ thread: string | null }, [string]>('SELECT thread FROM asks WHERE id = ?').get(id)?.thread ?? null
  }

  addQuestion(id: string, author: string, text: string, now = new Date()): Message {
    return this.addMessageRow(id, 'question', author, text, null, now.toISOString())
  }

  /** An answer, numbered after the ask's earlier answers. */
  addAnswer(id: string, author: string, text: string, now = new Date()): Message {
    return this.db.transaction(() => {
      const last = this.db.query<{ n: number | null }, [string]>("SELECT MAX(revision) AS n FROM messages WHERE ask = ? AND kind = 'answer'").get(id)
      return this.addMessageRow(id, 'answer', author, text, (last?.n ?? 0) + 1, now.toISOString())
    })()
  }

  private addMessageRow(ask: string, kind: 'question' | 'answer', author: string, text: string, revision: number | null, at: string): Message {
    const row = this.db.query<MessageRow, [string, string, string, string, number | null, string]>(
      'INSERT INTO messages (ask, kind, author, text, revision, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq, kind, author, text, revision, at',
    ).get(ask, kind, author, text, revision, at)!
    return toMessage(row)
  }

  getAsk(id: string): Ask | null {
    const row = this.db.query<AskRow, [string]>('SELECT * FROM asks WHERE id = ?').get(id)
    if (!row) return null
    const messages = this.db.query<MessageRow, [string]>('SELECT seq, kind, author, text, revision, at FROM messages WHERE ask = ? ORDER BY seq').all(id).map(toMessage)
    return {
      id: row.id,
      from: row.sender,
      ...(row.recipient ? { to: row.recipient } : {}),
      status: statusOf(messages),
      created: row.created,
      ...(row.link ? { link: row.link } : {}),
      messages,
    }
  }

  /** A sender's asks, newest first. */
  listAsks(from: string | null, limit = 20): Ask[] {
    const ids = from === null
      ? this.db.query<{ id: string }, [number]>('SELECT id FROM asks ORDER BY created DESC LIMIT ?').all(limit)
      : this.db.query<{ id: string }, [string, number]>('SELECT id FROM asks WHERE sender = ? ORDER BY created DESC LIMIT ?').all(from, limit)
    return ids.map(({ id }) => this.getAsk(id)!).filter(Boolean)
  }
}

function toMessage(row: MessageRow): Message {
  return {
    seq: row.seq,
    kind: row.kind,
    author: row.author,
    text: row.text,
    ...(row.revision !== null ? { revision: row.revision } : {}),
    at: row.at,
  }
}

/** Answered when an answer came after the latest question. */
export function statusOf(messages: Message[]): Status {
  const last = messages.at(-1)
  return last?.kind === 'answer' ? 'answered' : 'waiting'
}

/**
 * The answer a wait returns: the newest one after the asker's latest question, or with `after`,
 * the newest one with a revision above it (so a revised answer can be waited for too).
 */
export function answerFor(messages: Message[], after?: number): Message | null {
  const answers = messages.filter(m => m.kind === 'answer')
  if (after !== undefined) {
    const newer = answers.filter(m => (m.revision ?? 0) > after)
    return newer.at(-1) ?? null
  }
  const lastQuestion = messages.filter(m => m.kind === 'question').at(-1)?.seq ?? 0
  return answers.filter(m => m.seq > lastQuestion).at(-1) ?? null
}
