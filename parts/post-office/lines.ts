/**
 * Lines: direct conversations between a caller outside the office (an agent on someone's laptop,
 * coming in through the front door program) and one agent of the office.
 *
 * A line is a chat like any other to the agent it is with: its mailbox's transport is the agent's
 * Discord connection and its lines together (Mux), so the agent sees a message on a line as it
 * sees a DM, from a sender of its own kind (`cli`), and answers with `reply` or `mark` as it would
 * anywhere. Either side may write any number of messages, and the agent may answer or not.
 *
 * Lines are private: nothing on them goes to Discord. They are kept here, in SQLite beside the
 * mailboxes, where an admin reads them (`wstack lines`, the admin socket's GET /lines).
 *
 * The front door is a program: it signs in with its program token and says which caller each call
 * is for (it checks the caller's key; the post office trusts the program for that, as it trusts a
 * program's token for who a message is from). A program sees only the lines it opened, and a
 * caller only its own.
 */

import { Database } from 'bun:sqlite'
import { randomBytes } from 'crypto'
import type {
  ChannelInfo, HistoryQuery, Msg, Part, PermissionRequest, Presence, SendOptions, Transport, TransportHandlers,
} from '@wstack/common/types.ts'

/** A line's id: "line-" and 8 lowercase letters or digits. */
export const LINE_ID = /^line-[a-z0-9]{8}$/
/** A caller's name: what a person would call that agent. */
export const CALLER = /^[\w .·@()+-]{1,60}$/
/** The id a caller's messages have as their author, so the harness knows them (classify.ts). */
export const callerId = (name: string) => `cli:${name}`
export const isCallerId = (id: string) => id.startsWith('cli:')
export const MAX_TEXT = 16_000
/** The longest a wait holds a request open. */
export const MAX_WAIT_SECONDS = 50

/** Where the caller's latest message is, as the agent's reactions on it say. */
export type Outcome = 'seen' | 'done' | 'no_reply_needed' | 'parked'

export type LineMessage = {
  /** Its place on the line, and its id ("lm-<seq>"). */
  seq: number
  id: string
  from: 'caller' | 'agent'
  author: string
  text: string
  at: number
  edited?: number
  /** The agent's outcome on a caller's message (its reactions): seen, done, no_reply_needed. */
  outcome?: Outcome
}

/**
 * - waiting: the caller spoke last, and the agent has done nothing with it yet
 * - seen: the agent has it, and is on it
 * - answered: the agent wrote after the caller's latest message
 * - done / no_reply_needed: the agent marked the caller's latest message so, without writing
 */
export type Status = 'waiting' | 'seen' | 'answered' | 'done' | 'no_reply_needed'

export type LineView = {
  id: string
  caller: string
  /** The agent's id and the name people know it by. */
  agent: string
  agentName: string
  created: number
  status: Status
  /** What changed after the cursor asked with (all of it without one). */
  messages: LineMessage[]
  /** The cursor to ask with next: the line's latest change. */
  cursor: number
}

type LineRow = { id: string; caller: string; agent: string; program: string; created: number }
type MessageRow = { seq: number; line: string; side: 'caller' | 'agent'; author: string; text: string; at: number; edited: number | null; outcome: string | null; touched: number }

export type AgentEntry = { id: string; name: string; botId: string }

export type LinesOptions = {
  /** The SQLite file, beside the mailboxes. */
  db: string
  /** The office's agents, by mailbox id, with their names and bot ids (else setAgents). */
  agents?: () => AgentEntry[]
  /** The reactions the harness puts on messages (config.reactions), to read outcomes from. */
  reactions: { seen: string; done: string; noted: string; parked: string }
  now?: () => number
  log?: (line: string) => void
}

class Refused extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

const LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newLineId = () => `line-${[...randomBytes(16)].map(b => LOWER[b % 36]).join('').slice(0, 8)}`
const json = (body: unknown, status = 200) => Response.json(body, { status })

export class Lines {
  readonly db: Database
  private now: () => number
  private log: (line: string) => void
  /** Each agent's lines transport, by agent id, once its mailbox has started it. */
  private transports = new Map<string, LineTransport>()
  /** Requests waiting for something new: woken by any change. */
  private waiters = new Set<() => void>()
  /** The latest change: every write and every outcome takes the next number. */
  private clock: number
  private agents: () => AgentEntry[]

  constructor(private options: LinesOptions) {
    this.db = new Database(options.db, { create: true, strict: true })
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS lines (
        id TEXT PRIMARY KEY, caller TEXT NOT NULL, agent TEXT NOT NULL, program TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL REFERENCES lines(id), side TEXT NOT NULL,
        author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, edited INTEGER, outcome TEXT,
        touched INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_line ON messages(line, seq);
      CREATE INDEX IF NOT EXISTS messages_touched ON messages(touched);
    `)
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
    this.agents = options.agents ?? (() => [])
    this.clock = (this.db.query('SELECT MAX(touched) AS t FROM messages').get() as { t: number | null }).t ?? 0
  }

  // the post office's side

  /** The lines of one agent, as a transport its mailbox muxes with its Discord one. */
  transportFor(agentId: string): LineTransport {
    const t = new LineTransport(this, agentId)
    this.transports.set(agentId, t)
    return t
  }

  /** Who the office's agents are: the post office says, once its mailboxes are made. */
  setAgents(agents: () => AgentEntry[]): void {
    this.agents = agents
  }

  agent(id: string): AgentEntry | null {
    return this.agents().find(a => a.id === id) ?? null
  }

  line(id: string): LineRow | null {
    return (this.db.query('SELECT * FROM lines WHERE id = ?').get(id) as LineRow | null) ?? null
  }

  messageRow(id: string): MessageRow | null {
    const seq = Number(/^lm-(\d+)$/.exec(id)?.[1] ?? NaN)
    if (!Number.isFinite(seq)) return null
    return (this.db.query('SELECT * FROM messages WHERE seq = ?').get(seq) as MessageRow | null) ?? null
  }

  rows(line: string, query: HistoryQuery = {}): MessageRow[] {
    const seqOf = (id?: string) => (id ? Number(/^lm-(\d+)$/.exec(id)?.[1] ?? 0) : 0)
    const limit = Math.min(query.limit ?? 50, 100)
    if (query.after) {
      return this.db.query('SELECT * FROM messages WHERE line = ? AND seq > ? ORDER BY seq LIMIT ?').all(line, seqOf(query.after), limit) as MessageRow[]
    }
    if (query.around) {
      const s = seqOf(query.around)
      const before = this.db.query('SELECT * FROM messages WHERE line = ? AND seq < ? ORDER BY seq DESC LIMIT ?').all(line, s, Math.floor(limit / 2)) as MessageRow[]
      const rest = this.db.query('SELECT * FROM messages WHERE line = ? AND seq >= ? ORDER BY seq LIMIT ?').all(line, s, limit - before.length) as MessageRow[]
      return [...before.reverse(), ...rest]
    }
    const rows = query.before
      ? (this.db.query('SELECT * FROM messages WHERE line = ? AND seq < ? ORDER BY seq DESC LIMIT ?').all(line, seqOf(query.before), limit) as MessageRow[])
      : (this.db.query('SELECT * FROM messages WHERE line = ? ORDER BY seq DESC LIMIT ?').all(line, limit) as MessageRow[])
    return rows.reverse()
  }

  /** A message the agent wrote on one of its lines (its reply). */
  agentWrites(agentId: string, line: string, text: string): MessageRow {
    const row = this.line(line)
    if (!row || row.agent !== agentId) throw new Error(`no line ${line} here`)
    const name = this.agent(agentId)?.name ?? agentId
    return this.write(line, 'agent', name, text)
  }

  agentEdits(agentId: string, messageId: string, text: string): void {
    const m = this.messageRow(messageId)
    if (!m || m.side !== 'agent' || this.line(m.line)?.agent !== agentId) throw new Error(`no message ${messageId} of this agent's on a line`)
    this.db.query('UPDATE messages SET text = ?, edited = ?, touched = ? WHERE seq = ?').run(text, this.now(), ++this.clock, m.seq)
    this.wake()
  }

  /** The harness's reactions on a caller's message, read as where it is. */
  react(agentId: string, messageId: string, emoji: string, on: boolean): void {
    const m = this.messageRow(messageId)
    if (!m || m.side !== 'caller' || this.line(m.line)?.agent !== agentId) return
    const r = this.options.reactions
    const outcome: Outcome | null = emoji === r.done ? 'done' : emoji === r.noted ? 'no_reply_needed' : emoji === r.seen ? 'seen' : emoji === r.parked ? 'parked' : null
    if (!outcome) return
    let next: string | null = m.outcome
    if (on) {
      // a final outcome stays: seen or parked coming after it change nothing
      if (!(m.outcome === 'done' || m.outcome === 'no_reply_needed') || outcome === 'done' || outcome === 'no_reply_needed') next = outcome
    } else if (m.outcome === outcome) next = null
    if (next === m.outcome) return
    this.db.query('UPDATE messages SET outcome = ?, touched = ? WHERE seq = ?').run(next, ++this.clock, m.seq)
    this.wake()
  }

  private write(line: string, side: 'caller' | 'agent', author: string, text: string): MessageRow {
    const at = this.now()
    const row = this.db
      .query('INSERT INTO messages (line, side, author, text, at, touched) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
      .get(line, side, author, text, at, ++this.clock) as MessageRow
    this.wake()
    // the agent hears what was written on its line, its own reply too (as Discord echoes a bot's)
    const l = this.line(line)!
    const transport = this.transports.get(l.agent)
    if (transport) queueMicrotask(() => transport.heard(this.toMsg(l, row)))
    return row
  }

  toMsg(line: LineRow, m: MessageRow): Msg {
    const agent = this.agent(line.agent)
    const authorId = m.side === 'caller' ? callerId(line.caller) : (agent?.botId ?? line.agent)
    return {
      id: `lm-${m.seq}`,
      channelId: line.id,
      authorId,
      authorName: m.author,
      authorIsBot: true,
      content: m.text,
      createdAt: m.at,
      ...(m.edited ? { editedAt: m.edited } : {}),
      mentions: [],
      mentionRoleIds: [],
      mentionEveryone: false,
      attachments: [],
    }
  }

  channelInfo(line: LineRow): ChannelInfo {
    return { id: line.id, kind: 'line', name: `a line with ${line.caller}`, dmUserId: callerId(line.caller) }
  }

  // the views

  view(line: LineRow, after = 0): LineView {
    const all = this.db.query('SELECT * FROM messages WHERE line = ? ORDER BY seq').all(line.id) as MessageRow[]
    const agent = this.agent(line.agent)
    return {
      id: line.id,
      caller: line.caller,
      agent: line.agent,
      agentName: agent?.name ?? line.agent,
      created: line.created,
      status: statusOf(all),
      messages: all.filter(m => m.touched > after).map(messageOf),
      cursor: all.reduce((c, m) => Math.max(c, m.touched), 0),
    }
  }

  /** Every line, newest first, for an admin. */
  all(limit = 50): LineView[] {
    return (this.db.query('SELECT * FROM lines ORDER BY created DESC LIMIT ?').all(limit) as LineRow[]).map(l => this.view(l))
  }

  // the program API

  /** A program's request, or null when it is not one of these routes. */
  async fetch(request: Request, program: string | null): Promise<Response | null> {
    const url = new URL(request.url)
    const path = url.pathname.replace(/\/+$/, '')
    if (!/^\/lines(\/|$)/.test(path)) return null
    if (!program) return json({ error: 'a valid program token is needed' }, 401)
    try {
      const m = request.method
      if (m === 'POST' && path === '/lines') return json(this.open(program, await body(request)), 201)
      if (m === 'GET' && path === '/lines') {
        const caller = checkCaller(url.searchParams.get('caller'))
        const latest = Number(url.searchParams.get('latest') ?? 0)
        if (latest > 0) return json({ lines: this.latest(program, caller, Math.min(Math.floor(latest), 50)) })
        return json(await this.inbox(program, caller, Number(url.searchParams.get('after') ?? 0), seconds(url)))
      }
      if (m === 'GET' && path === '/lines/agents') return json({ agents: this.agents().map(a => ({ id: a.id, name: a.name })) })
      const one = /^\/lines\/(line-[a-z0-9]{8})$/.exec(path)
      if (one) {
        if (m === 'GET') {
          const caller = checkCaller(url.searchParams.get('caller'))
          return json(await this.waitOn(this.owned(one[1]!, program, caller), Number(url.searchParams.get('after') ?? 0), seconds(url)))
        }
        if (m === 'POST') {
          const b = await body(request)
          const line = this.owned(one[1]!, program, checkCaller(b.caller))
          const row = this.write(line.id, 'caller', line.caller, checkText(b.text))
          return json({ message: messageOf(row), line: this.view(line, row.touched - 1) }, 201)
        }
      }
      return json({ error: 'no such endpoint' }, 404)
    } catch (e) {
      if (e instanceof Refused) return json({ error: e.message }, e.status)
      this.log(`lines: ${program}: ${e}`)
      return json({ error: String(e) }, 500)
    }
  }

  private open(program: string, b: Record<string, unknown>): LineView {
    const caller = checkCaller(b.caller)
    const text = checkText(b.text)
    const to = String(b.to ?? '').trim()
    if (!to) throw new Refused('say which agent the line is to: to (an id or a name)')
    const wanted = to.toLowerCase()
    const agent = this.agents().find(a => a.id.toLowerCase() === wanted || a.name.toLowerCase() === wanted)
    if (!agent) throw new Refused(`no agent ${JSON.stringify(to)} here; the agents are ${this.agents().map(a => a.name).join(', ')}`, 404)
    const id = newLineId()
    this.db.query('INSERT INTO lines (id, caller, agent, program, created) VALUES (?, ?, ?, ?, ?)').run(id, caller, agent.id, program, this.now())
    this.log(`lines: ${caller} opened ${id} to ${agent.id}`)
    const row = this.write(id, 'caller', caller, text)
    return this.view(this.line(id)!, row.touched - 1)
  }

  private owned(id: string, program: string, caller: string): LineRow {
    const line = this.line(id)
    // someone else's line is no line, to this caller
    if (!line || line.program !== program || line.caller !== caller) throw new Refused(`no line ${id}`, 404)
    return line
  }

  /** What changed on one line after the cursor, waiting up to `timeout` s for something from the agent. */
  private async waitOn(line: LineRow, after: number, timeout: number): Promise<LineView> {
    const fresh = () => {
      const v = this.view(line, after)
      return v.messages.some(news) ? v : null
    }
    return (await this.until(fresh, timeout)) ?? this.view(line, after)
  }

  /** A caller's lines with something from their agents after the cursor, waiting up to `timeout` s. */
  private async inbox(program: string, caller: string, after: number, timeout: number): Promise<{ lines: LineView[]; cursor: number }> {
    const lines = () => this.db.query('SELECT * FROM lines WHERE program = ? AND caller = ? ORDER BY created DESC LIMIT 200').all(program, caller) as LineRow[]
    const fresh = () => {
      const views = lines().map(l => this.view(l, after)).filter(v => v.messages.some(news))
      return views.length ? views : null
    }
    const found = (await this.until(fresh, timeout)) ?? []
    const cursor = Math.max(after, ...lines().map(l => this.view(l).cursor))
    return { lines: found, cursor }
  }

  /** A caller's lines that something was last said on, newest first, each with only its last message. */
  private latest(program: string, caller: string, limit: number): LineView[] {
    const rows = this.db
      .query('SELECT l.* FROM lines l JOIN messages m ON m.line = l.id WHERE l.program = ? AND l.caller = ? GROUP BY l.id ORDER BY MAX(m.seq) DESC LIMIT ?')
      .all(program, caller, limit) as LineRow[]
    return rows.map(l => {
      const view = this.view(l)
      return { ...view, messages: view.messages.slice(-1) }
    })
  }

  private async until<T>(check: () => T | null, timeout: number): Promise<T | null> {
    const now = check()
    if (now || timeout <= 0) return now
    return new Promise(resolve => {
      const done = (value: T | null) => {
        clearTimeout(timer)
        this.waiters.delete(wake)
        resolve(value)
      }
      const wake = () => {
        const v = check()
        if (v) done(v)
      }
      const timer = setTimeout(() => done(null), Math.min(timeout, MAX_WAIT_SECONDS) * 1000)
      this.waiters.add(wake)
    })
  }

  private wake(): void {
    for (const w of [...this.waiters]) w()
  }
}

/** What a waiting caller is woken for: the agent wrote, or settled a message without writing. Seen is not enough. */
const news = (m: LineMessage) => m.from === 'agent' || m.outcome === 'done' || m.outcome === 'no_reply_needed'

function messageOf(m: MessageRow): LineMessage {
  return {
    seq: m.seq,
    id: `lm-${m.seq}`,
    from: m.side,
    author: m.author,
    text: m.text,
    at: m.at,
    ...(m.edited ? { edited: m.edited } : {}),
    ...(m.outcome ? { outcome: m.outcome as Outcome } : {}),
  }
}

export function statusOf(messages: { side: 'caller' | 'agent'; outcome: string | null }[]): Status {
  const last = messages.at(-1)
  if (!last) return 'waiting'
  if (last.side === 'agent') return 'answered'
  if (last.outcome === 'done' || last.outcome === 'no_reply_needed' || last.outcome === 'seen') return last.outcome
  return 'waiting'
}

function checkCaller(value: unknown): string {
  const caller = String(value ?? '')
  if (!CALLER.test(caller)) throw new Refused('a caller name is needed (letters, digits, spaces and . · @ ( ) - _, up to 60)')
  return caller
}

function checkText(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!text) throw new Refused('text is empty')
  if (text.length > MAX_TEXT) throw new Refused(`text is longer than ${MAX_TEXT} characters`)
  return text
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const b = await request.json()
    return b && typeof b === 'object' ? (b as Record<string, unknown>) : {}
  } catch {
    throw new Refused('the body must be JSON')
  }
}

function seconds(url: URL): number {
  const t = Number(url.searchParams.get('timeout') ?? 0)
  return Number.isFinite(t) && t > 0 ? Math.min(t, MAX_WAIT_SECONDS) : 0
}

/** One agent's lines, as far as the harness goes: a chat platform with only lines in it. */
export class LineTransport {
  private handlers: TransportHandlers | null = null

  constructor(private lines: Lines, readonly agentId: string) {}

  start(handlers: TransportHandlers): void {
    this.handlers = handlers
  }

  stop(): void {
    this.handlers = null
  }

  heard(msg: Msg): void {
    this.handlers?.onMessage(msg)
  }

  mine(chatId: string): LineRow {
    const line = this.lines.line(chatId)
    if (!line || line.agent !== this.agentId) throw new Error(`chat ${chatId} is not one of this agent's lines`)
    return line
  }

  channel(id: string): ChannelInfo | null {
    const line = this.lines.line(id)
    return line && line.agent === this.agentId ? this.lines.channelInfo(line) : null
  }

  history(channelId: string, query: HistoryQuery): Msg[] {
    const line = this.mine(channelId)
    return this.lines.rows(line.id, query).map(m => this.lines.toMsg(line, m))
  }

  send(channelId: string, options: SendOptions): string {
    this.mine(channelId)
    if (options.files?.length) throw new Error('a line carries text only: put what the files say in the text, or where to find them')
    return `lm-${this.lines.agentWrites(this.agentId, channelId, options.text).seq}`
  }

  edit(channelId: string, messageId: string, text: string): void {
    this.mine(channelId)
    this.lines.agentEdits(this.agentId, messageId, text)
  }

  react(channelId: string, messageId: string, emoji: string, on: boolean): void {
    this.mine(channelId)
    this.lines.react(this.agentId, messageId, emoji, on)
  }
}

/** A line's chat id, as opposed to a Discord one. */
export const isLine = (chatId: string) => LINE_ID.test(chatId)

/**
 * An agent's Discord transport and its lines as one: a chat id that is a line's goes to the lines,
 * anything else to Discord.
 */
export class Mux implements Transport {
  constructor(private main: Transport, private lines: LineTransport) {}

  me() {
    return this.main.me()
  }
  async start(handlers: TransportHandlers): Promise<void> {
    this.lines.start(handlers)
    await this.main.start(handlers)
  }
  async stop(): Promise<void> {
    this.lines.stop()
    await this.main.stop()
  }
  listChannels() {
    return this.main.listChannels()
  }
  members() {
    return this.main.members()
  }
  async names(ids: string[]): Promise<Record<string, string>> {
    const callers = ids.filter(isCallerId)
    const named = await this.main.names(ids.filter(id => !isCallerId(id)))
    for (const id of callers) named[id] = id.slice(4)
    return named
  }
  async rolesOf(serverId: string, userId: string) {
    return isCallerId(userId) ? null : this.main.rolesOf(serverId, userId)
  }
  async channel(id: string): Promise<ChannelInfo | null> {
    return isLine(id) ? this.lines.channel(id) : this.main.channel(id)
  }
  async history(channelId: string, query: HistoryQuery): Promise<Msg[]> {
    return isLine(channelId) ? this.lines.history(channelId, query) : this.main.history(channelId, query)
  }
  async send(channelId: string, options: SendOptions): Promise<string> {
    return isLine(channelId) ? this.lines.send(channelId, options) : this.main.send(channelId, options)
  }
  async edit(channelId: string, messageId: string, text: string, parts?: Part[]): Promise<void> {
    return isLine(channelId) ? this.lines.edit(channelId, messageId, text) : this.main.edit(channelId, messageId, text, parts)
  }
  async react(channelId: string, messageId: string, emoji: string): Promise<void> {
    return isLine(channelId) ? this.lines.react(channelId, messageId, emoji, true) : this.main.react(channelId, messageId, emoji)
  }
  async unreact(channelId: string, messageId: string, emoji: string): Promise<void> {
    return isLine(channelId) ? this.lines.react(channelId, messageId, emoji, false) : this.main.unreact(channelId, messageId, emoji)
  }
  async typing(channelId: string): Promise<void> {
    if (!isLine(channelId)) await this.main.typing(channelId)
  }
  async createThread(channelId: string, name: string, messageId?: string): Promise<string> {
    if (isLine(channelId)) throw new Error('a line has no threads')
    return this.main.createThread(channelId, name, messageId)
  }
  createForumPost(channelId: string, title: string, text: string, tags: string[]): Promise<string> {
    return this.main.createForumPost(channelId, title, text, tags)
  }
  openDm(userId: string): Promise<string> {
    if (isCallerId(userId)) throw new Error('a caller outside the office is reached on its line, not in a DM')
    return this.main.openDm(userId)
  }
  setPresence(presence: Presence): Promise<void> {
    return this.main.setPresence(presence)
  }
  async download(channelId: string, messageId: string, dir: string): Promise<string[]> {
    return isLine(channelId) ? [] : this.main.download(channelId, messageId, dir)
  }
  askPermission(userIds: string[], request: PermissionRequest): Promise<void> {
    return this.main.askPermission(userIds, request)
  }
}
