/**
 * The message record: every message seen, where it is on its way to an outcome, and how far each
 * channel has been read. One SQLite file, so it survives restarts and can be read by the hook
 * (a separate process) while the server runs.
 */

import { Database } from 'bun:sqlite'
import { mkdirSync } from 'fs'
import { dirname } from 'path'
import { isPerson, type Addressed, type ChannelInfo, type MessageState, type Msg, type Outcome, type SenderKind } from './types.ts'

export type Row = {
  id: string
  channelId: string
  authorId: string
  authorName: string
  kind: SenderKind
  addressed: Addressed
  content: string
  createdAt: number
  editedAt: number | null
  replyToId: string | null
  mentions: string
  attachments: string
  state: MessageState
  /** When it should be handed to the session (queued), else null. */
  dueAt: number | null
  deliveredAt: number | null
  outcome: Outcome | null
  outcomeAt: number | null
  /** Arrived while this agent was not listening, found when catching up. */
  missed: number
  nudges: number
  /** When the agent was last reminded of it. */
  nudgedAt: number | null
  /** Shown to the session as context of another delivery. */
  shown: number
  deleted: number
  /** What is kept about it for its hand-over (a Note, as JSON), or null. */
  note: string | null
}

/**
 * What the router said about a message, kept on the message between the decision and the
 * hand-over, so that a restart in between loses none of it. Everything but `given` is for the
 * hand-over and goes once it is made.
 */
export type Note = {
  /** The router gave this agent the message, or another agent passed it on: this agent may pass it on. */
  given?: true
  /** The router picked this agent for a fellow agent's message. */
  picked?: true
  /** It names other agents, who have it, and the router woke this agent as well: whom it names. */
  also?: string
  /** What the router said to the agents about a loop it saw. */
  loop?: string
  /** How the router read a message that leans on what came before it. */
  reading?: string
  /** The message's files, as the router was shown them. */
  previews?: string
  /** Who passed it to this agent, and why. */
  passedBy?: string
  passReason?: string
}

export function noteOf(row: Pick<Row, 'note'>): Note {
  try {
    return row.note ? (JSON.parse(row.note) as Note) : {}
  } catch {
    return {}
  }
}

const COLUMNS = `id, channel_id AS channelId, author_id AS authorId, author_name AS authorName, kind,
  addressed, content, created_at AS createdAt, edited_at AS editedAt, reply_to_id AS replyToId,
  mentions, attachments, state, due_at AS dueAt, delivered_at AS deliveredAt, outcome,
  outcome_at AS outcomeAt, missed, nudges, nudged_at AS nudgedAt, shown, deleted, note`

/** Snowflake ids are numbers too long for a JS number: compare by length, then text. */
export function idAfter(a: string, b: string): boolean {
  return a.length !== b.length ? a.length > b.length : a > b
}

export class Store {
  private db: Database

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL,
        kind TEXT NOT NULL, addressed TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL,
        edited_at INTEGER, reply_to_id TEXT, mentions TEXT NOT NULL DEFAULT '[]',
        attachments TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, due_at INTEGER, delivered_at INTEGER,
        outcome TEXT, outcome_at INTEGER, missed INTEGER NOT NULL DEFAULT 0, nudges INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0, nudged_at INTEGER, shown INTEGER NOT NULL DEFAULT 0, note TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_channel ON messages (channel_id, created_at);
      CREATE INDEX IF NOT EXISTS messages_state ON messages (state);
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY, info TEXT NOT NULL, last_seen_id TEXT, shown_through INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    // records made before these columns existed
    for (const column of ['nudged_at INTEGER', 'shown INTEGER NOT NULL DEFAULT 0', 'note TEXT']) {
      try {
        this.db.exec(`ALTER TABLE messages ADD COLUMN ${column}`)
      } catch {}
    }
  }

  close(): void {
    this.db.close()
  }

  // the office's logs (post-office/office-log.ts)

  /**
   * Keeps the ids of the messages that change until they are sent to the logs. The database does it
   * itself, so no change is missed. Turned on, everything in the record is to be sent; off, nothing.
   */
  keepUnsent(on: boolean): void {
    const kept = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'unsent_changed'").get() !== null
    if (on === kept) return
    this.db.transaction(() => {
      if (!on) return this.db.exec('DROP TRIGGER unsent_new; DROP TRIGGER unsent_changed; DROP TABLE unsent')
      // each change gets a number of its own: one that comes while the last is being sent stays
      const note = 'BEGIN DELETE FROM unsent WHERE id = NEW.id; INSERT INTO unsent (id) VALUES (NEW.id); END'
      this.db.exec(`
        CREATE TABLE unsent (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE);
        CREATE TRIGGER unsent_new AFTER INSERT ON messages ${note};
        CREATE TRIGGER unsent_changed AFTER UPDATE ON messages ${note};
        INSERT INTO unsent (id) SELECT id FROM messages ORDER BY created_at, id;
      `)
    })()
  }

  /**
   * Messages that changed since they were last sent, oldest change first, as the logs keep them.
   * What a stranger wrote, or someone deleted, is left out: that it was there is enough.
   */
  unsent(limit: number) {
    const rows = this.db
      .query(`SELECT seq, ${COLUMNS.replace(/^id/, 'messages.id AS id')}, info FROM unsent JOIN messages ON messages.id = unsent.id LEFT JOIN channels ON channels.id = channel_id ORDER BY seq LIMIT ?`)
      .all(limit) as (Row & { seq: number; info: string | null })[]
    return rows.map(r => {
      const channel = JSON.parse(r.info ?? 'null') as ChannelInfo | null
      const files = JSON.parse(r.attachments) as Msg['attachments']
      const hidden = r.kind === 'stranger' || r.deleted === 1
      return {
        seq: r.seq,
        message: {
          id: r.id, chatId: r.channelId, chat: channel?.name ?? '', chatKind: channel?.kind ?? '', parent: channel?.parentName ?? '', senderId: r.authorId, sender: r.authorName,
          senderKind: r.kind, addressed: r.addressed, text: hidden ? '' : r.content, replyTo: r.replyToId, files: hidden ? [] : files.map(f => f.name), at: r.createdAt, editedAt: r.editedAt,
          state: r.state, deliveredAt: r.deliveredAt, outcome: r.outcome, outcomeAt: r.outcomeAt, missed: r.missed, nudges: r.nudges, shown: r.shown, deleted: r.deleted,
        },
      }
    })
  }

  /** These changes are in the logs. */
  sent(seqs: number[]): void {
    const done = this.db.query('DELETE FROM unsent WHERE seq = ?')
    this.db.transaction(() => seqs.forEach(seq => done.run(seq)))()
  }

  // messages

  has(id: string): boolean {
    return this.db.query('SELECT 1 FROM messages WHERE id = ?').get(id) !== null
  }

  get(id: string): Row | null {
    return this.db.query(`SELECT ${COLUMNS} FROM messages WHERE id = ?`).get(id) as Row | null
  }

  insert(msg: Msg, kind: SenderKind, addressed: Addressed, state: MessageState, dueAt: number | null, missed: boolean): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO messages (id, channel_id, author_id, author_name, kind, addressed, content,
           created_at, edited_at, reply_to_id, mentions, attachments, state, due_at, missed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id, msg.channelId, msg.authorId, msg.authorName, kind, addressed, textOf(msg), msg.createdAt,
        msg.editedAt ?? null, msg.replyToId ?? null, JSON.stringify(msg.mentions),
        JSON.stringify(msg.attachments), state, dueAt, missed ? 1 : 0,
      )
  }

  updateContent(id: string, content: string, editedAt: number, addressed: Addressed): void {
    this.db.query('UPDATE messages SET content = ?, edited_at = ?, addressed = ? WHERE id = ?').run(content, editedAt, addressed, id)
  }

  setState(id: string, state: MessageState, dueAt: number | null = null): void {
    this.db.query('UPDATE messages SET state = ?, due_at = ? WHERE id = ?').run(state, dueAt, id)
  }

  markDelivered(id: string, at: number): void {
    this.db.query("UPDATE messages SET state = 'delivered', due_at = NULL, delivered_at = ? WHERE id = ?").run(at, id)
  }

  resolve(id: string, outcome: Outcome, at: number): void {
    this.db.query("UPDATE messages SET state = 'resolved', due_at = NULL, outcome = ?, outcome_at = ? WHERE id = ?").run(outcome, at, id)
  }

  markDeleted(id: string): void {
    this.db.query('UPDATE messages SET deleted = 1 WHERE id = ?').run(id)
  }

  /** Keeps a note with a message for its hand-over; an empty one keeps nothing. */
  setNote(id: string, note: Note): void {
    this.db.query('UPDATE messages SET note = ? WHERE id = ?').run(Object.keys(note).length > 0 ? JSON.stringify(note) : null, id)
  }

  countNudge(id: string, at: number): void {
    this.db.query('UPDATE messages SET nudges = nudges + 1, nudged_at = ? WHERE id = ?').run(at, id)
  }

  /** Queued messages whose time has come, oldest first. */
  due(now: number): Row[] {
    return this.db
      .query(`SELECT ${COLUMNS} FROM messages WHERE state = 'queued' AND due_at <= ? AND deleted = 0 ORDER BY created_at, id`)
      .all(now) as Row[]
  }

  /** Delivered messages that still have no outcome, oldest first. */
  open(channelId?: string): Row[] {
    const where = channelId ? 'AND channel_id = ?' : ''
    const query = this.db.query(
      `SELECT ${COLUMNS} FROM messages WHERE state = 'delivered' AND deleted = 0 ${where} ORDER BY created_at, id`,
    )
    return (channelId ? query.all(channelId) : query.all()) as Row[]
  }

  /**
   * Context the session has not been shown yet: messages of this chat kept as context, plus,
   * after the given message, fellow agents' messages still waiting their turn. Oldest first,
   * split into what came before the message and what came after it.
   */
  around(row: Row, limit: number): { before: Row[]; after: Row[] } {
    const rows = this.db
      .query(
        `SELECT ${COLUMNS} FROM messages WHERE channel_id = ? AND id != ? AND deleted = 0 AND shown = 0
           AND kind != 'stranger' AND kind != 'self'
           AND (state = 'context' OR (state = 'queued' AND kind = 'agent' AND addressed != 'you'))
         ORDER BY created_at DESC, id DESC LIMIT 400`,
      )
      .all(row.channelId, row.id) as Row[]
    const isBefore = (r: Row) => r.createdAt < row.createdAt || (r.createdAt === row.createdAt && idAfter(row.id, r.id))
    const before = rows.filter(r => isBefore(r) && r.state === 'context').slice(0, limit).reverse()
    const after = rows.filter(r => !isBefore(r)).reverse().slice(-limit)
    return { before, after }
  }

  /** Everything kept as context that the session has still not been shown, in any chat: oldest first. */
  unshownContext(limit: number): Row[] {
    const rows = this.db
      .query(
        `SELECT ${COLUMNS} FROM messages WHERE state = 'context' AND shown = 0 AND deleted = 0
           AND kind != 'stranger' AND kind != 'self' ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as Row[]
    return rows.reverse()
  }

  markShown(ids: string[]): void {
    for (const id of ids) this.db.query('UPDATE messages SET shown = 1 WHERE id = ?').run(id)
  }

  /** The last messages of a channel from the record, oldest first. */
  recent(channelId: string, limit: number): Row[] {
    const rows = this.db
      .query(`SELECT ${COLUMNS} FROM messages WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(channelId, limit) as Row[]
    return rows.reverse()
  }

  /** What this agent was last asked by people, and what it last said, across all chats: newest first. */
  recentWork(limit: number): Row[] {
    return this.db
      .query(
        `SELECT ${COLUMNS} FROM messages WHERE deleted = 0 AND (outcome IS NULL OR outcome != 'failed')
           AND ((kind IN ('admin', 'member') AND (addressed = 'you' OR state = 'delivered' OR outcome IN ('replied', 'done'))) OR kind = 'self')
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as Row[]
  }

  /** What admins said to this agent since then, as they were handed to it: the newest few, oldest first. */
  adminWords(since: number, limit: number): Row[] {
    const rows = this.db
      .query(
        `SELECT ${COLUMNS} FROM messages WHERE kind = 'admin' AND deleted = 0 AND delivered_at IS NOT NULL AND created_at >= ?
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(since, limit) as Row[]
    return rows.reverse()
  }

  search(text: string, channelId: string | undefined, limit: number): Row[] {
    const like = `%${text.replace(/[\\%_]/g, c => '\\' + c)}%`
    const where = channelId ? 'AND channel_id = ?' : ''
    const query = this.db.query(
      `SELECT ${COLUMNS} FROM messages WHERE content LIKE ? ESCAPE '\\' AND deleted = 0 AND kind != 'stranger' ${where}
         ORDER BY created_at DESC LIMIT ?`,
    )
    return (channelId ? query.all(like, channelId, limit) : query.all(like, limit)) as Row[]
  }

  /**
   * The agent messages in a row that end this channel's record, as of a message written at `at`: no
   * person speaking between, and no quiet of gapMs or longer (0: however long the quiet). count: how
   * many; since: when the first was written; lastHour: how many of them in the hour before `at`.
   */
  agentRun(channelId: string, at: number, gapMs: number): { count: number; since: number; lastHour: number } {
    const rows = this.db
      .query('SELECT kind, created_at AS createdAt FROM messages WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT 5000')
      .iterate(channelId) as Iterable<{ kind: SenderKind; createdAt: number }>
    const run = { count: 0, since: at, lastHour: 0 }
    for (const row of rows) {
      if (isPerson(row.kind)) break
      if (row.kind !== 'agent' && row.kind !== 'cli' && row.kind !== 'self') continue
      if (gapMs > 0 && run.since - row.createdAt >= gapMs) break
      run.since = row.createdAt
      run.count++
      if (at - row.createdAt < 60 * 60_000) run.lastHour++
    }
    return run
  }

  // channels

  saveChannel(info: ChannelInfo): void {
    this.db
      .query('INSERT INTO channels (id, info) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET info = excluded.info')
      .run(info.id, JSON.stringify(info))
  }

  channel(id: string): ChannelInfo | null {
    const row = this.db.query('SELECT info FROM channels WHERE id = ?').get(id) as { info: string } | null
    return row ? (JSON.parse(row.info) as ChannelInfo) : null
  }

  channels(): ChannelInfo[] {
    return (this.db.query('SELECT info FROM channels').all() as { info: string }[]).map(r => JSON.parse(r.info) as ChannelInfo)
  }

  lastSeen(channelId: string): string | null {
    const row = this.db.query('SELECT last_seen_id FROM channels WHERE id = ?').get(channelId) as { last_seen_id: string | null } | null
    return row?.last_seen_id ?? null
  }

  /** Moves a channel's read position forward, never back. */
  sawMessage(channelId: string, messageId: string): void {
    const last = this.lastSeen(channelId)
    if (last && !idAfter(messageId, last)) return
    this.db
      .query(`INSERT INTO channels (id, info, last_seen_id) VALUES (?, '{}', ?) ON CONFLICT (id) DO UPDATE SET last_seen_id = excluded.last_seen_id`)
      .run(channelId, messageId)
  }

  // small facts

  getFact(key: string): string | null {
    const row = this.db.query('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | null
    return row?.value ?? null
  }

  setFact(key: string, value: string): void {
    this.db.query('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
  }
}

/** A message's text, with what is not plain content (forwards, embeds) appended. */
export function textOf(msg: Msg): string {
  if (!msg.extra) return msg.content
  return msg.content ? `${msg.content}\n${msg.extra}` : msg.extra
}
