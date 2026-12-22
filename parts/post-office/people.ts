/**
 * Programs asking people, through the office bot: the one way a program (airlock, a watcher, a
 * deploy) asks an admin anything, so no program needs a Discord bot of its own.
 *
 * - A card: a program posts a question (a title, a body, buttons, and optionally a Review button
 *   that opens the text for the admin to edit before choosing). The office bot posts it to an
 *   admin's DMs or a channel, only admins can answer it, the first answer counts, and the card
 *   then shows who chose what. The program gets the answer back by waiting on the card or on its
 *   events.
 * - A conversation: what admins DM the office bot goes to the programs set up to take it (the
 *   manager config's `dms` on a program), each in its own stream of events, and a program answers
 *   in the DM.
 * - The office's own cards (askAdmins): what an agent asks about its desktop (desktops.ts), and what
 *   it wants to run on a person's computer whose check isn't sure (computers.ts). They go
 *   to every admin, may carry a picture, and their answers go to `onAnswer` and not to a program.
 *
 * - A post: a program with a channel of its own (the manager config's `channel` on a program) posts
 *   its messages there, for the router to give to whichever agent fits. The mailboxes take what the
 *   office bot posts in that channel for the program's message (classify.ts), and nothing else of
 *   the bot's.
 *
 * Everything is kept in SQLite beside the mailboxes, so a restart of the manager loses no card or
 * answer, and a card's buttons still work after one. A program signs in with its program token
 * (senders.ts), and sees only its own cards and events. The API is in README.md, "Programs asking
 * people".
 */

import { Database } from 'bun:sqlite'
import { randomBytes } from 'crypto'

export type ButtonStyle = 'primary' | 'secondary' | 'success' | 'danger'
/**
 * A button that answers the card with its id, one that only opens a link, or (on the office's own
 * cards) one that gives whoever presses it a link to an agent's desktop.
 */
export type Button = { id: string; label: string; style?: ButtonStyle } | { label: string; url: string } | { label: string; desktop: string }
/** The Review button: opens `text` for the admin to edit, and answers with `choice` and the edited text. */
export type Review = { text: string; choice?: string; label?: string; style?: ButtonStyle; title?: string; field?: string }
export type Where = { user: string } | { channel: string }
export type AskSpec = { title: string; body?: string; to?: Where | { admins: true }; buttons?: Button[]; review?: Review; key?: string }

export type Answer = { choice: string; label: string; text?: string; by: { id: string; name: string }; at: number }
export type Status = 'open' | 'answered' | 'withdrawn'
export type Question = { id: string; status: Status; title: string; created: number; answer?: Answer; note?: string }

export type Attachment = { name: string; type: string; size: number; url: string }
/** A DM to the office bot, as a program sees it (attachments are fetched through the API). */
export type Dm = { user: { id: string; name: string }; channel: string; message: string; text: string; attachments: Omit<Attachment, 'url'>[]; at: number }
export type Event = { seq: number; type: 'answer'; ask: Question } | { seq: number; type: 'dm'; dm: Dm }

/** What a card shows: the bot draws it. */
export type Card = { id: string; title: string; body: string; buttons: Button[]; review?: Review; status: Status; outcome?: string }
export type CardRef = { channel: string; message: string }

/** The office bot, as far as programs asking people go (ManagerBot; a fake in tests). */
export interface OfficeChat {
  /** picture: a PNG shown on the card until it is redrawn (it was answered, or withdrawn). */
  postCard(to: Where, card: Card, picture?: Uint8Array): Promise<CardRef>
  editCard(ref: CardRef, card: Card): Promise<void>
  /** Sends an admin a DM; long text is split. The ids of the messages sent. */
  dm(user: string, text: string, replyTo?: string): Promise<string[]>
  typing(user: string): Promise<void>
  /** Posts one message in a channel, the whole text as a file with it when it is too long. The message's id. */
  say(channel: string, text: string, key: string): Promise<string>
}

export type PeopleOptions = {
  /** The SQLite file, beside the mailboxes. */
  db: string
  /** Who may answer cards, and whose DMs go to programs. */
  admins: string[]
  /** Where a card goes when the program does not say: here, else the first admin's DMs. */
  opsChannel?: string
  /** The programs that take what admins DM the office bot. */
  dmPrograms?: string[]
  /** The programs that post in a channel of their own, and which. */
  channels?: Record<string, string>
  /** The program a request's bearer token belongs to (PostOffice.program). */
  program: (request: Request) => string | null
  log?: (line: string) => void
  /** For a DM's attachments; a fake in tests. */
  fetcher?: typeof fetch
  /** An answer to one of the office's own cards (askAdmins), by the name it was asked under. */
  onAnswer?: (program: string, spec: AskSpec, question: Question) => void
  /** The office has no bot set up: nothing can be asked, and programs are told so. */
  noBot?: boolean
}

/** The longest one request waits, under the 100 s a proxy in front may allow. */
export const MAX_WAIT_SECONDS = 50
/** A program that waited for its events this recently is listening. */
const LISTENING_MS = 90_000
/** Events are kept this long for a program to read. */
const KEEP_EVENTS_MS = 14 * 24 * 60 * 60_000
const MAX_ATTACHMENT = 25 * 1024 * 1024

const ID = /^ask-[a-z0-9]{10}$/
const CHOICE = /^[\w.-]{1,40}$/
const SNOWFLAKE = /^\d{5,25}$/

class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

type Row = { id: string; program: string; key: string | null; spec: string; status: Status; answer: string | null; ref: string | null; created: number; note: string | null; picture: Uint8Array | null }

const answers = (b: Button): b is { id: string; label: string; style?: ButtonStyle } => 'id' in b

/** Checks a program's card, and says what is wrong with it. */
export function checkSpec(spec: AskSpec, admins: string[]): AskSpec {
  if (typeof spec?.title !== 'string' || !spec.title.trim() || spec.title.length > 256) throw new Refused('a card needs a title of at most 256 characters')
  if (spec.body !== undefined && (typeof spec.body !== 'string' || spec.body.length > 4000)) throw new Refused('a body is text of at most 4000 characters')
  const buttons = spec.buttons ?? []
  if (!Array.isArray(buttons)) throw new Refused('buttons is a list')
  for (const b of buttons) {
    if (typeof b?.label !== 'string' || !b.label.trim() || b.label.length > 80) throw new Refused('each button needs a label of at most 80 characters')
    if ('url' in b ? !/^https?:\/\//.test(String(b.url)) : 'desktop' in b || !CHOICE.test(String((b as { id?: string }).id))) {
      throw new Refused('a button has an id ([A-Za-z0-9_.-], at most 40) or an http(s) url')
    }
  }
  const ids = buttons.filter(answers).map(b => b.id)
  const review = spec.review
  if (review) {
    if (typeof review.text !== 'string' || review.text.length > 4000) throw new Refused('review.text is text of at most 4000 characters')
    if (review.choice !== undefined && !CHOICE.test(review.choice)) throw new Refused('review.choice is like a button id')
    ids.push(review.choice ?? 'review')
  }
  if (new Set(ids).size !== ids.length) throw new Refused('two buttons answer with the same id')
  if (ids.length === 0) throw new Refused('a card needs a button to answer it with (or a review)')
  if (buttons.length + (review ? 1 : 0) > 5) throw new Refused('at most five buttons, the Review button included')
  const to = spec.to
  if (to !== undefined) {
    if ('user' in to ? !admins.includes(String(to.user)) : !SNOWFLAKE.test(String((to as { channel?: string }).channel))) {
      throw new Refused('to is { user: <an admin> } or { channel: <a channel id> }')
    }
  }
  if (spec.key !== undefined && (typeof spec.key !== 'string' || spec.key.length > 200)) throw new Refused('key is text of at most 200 characters')
  return spec
}

export class People {
  private readonly db: Database
  private chat: OfficeChat | null = null
  private readonly log: (line: string) => void
  private readonly fetcher: typeof fetch
  /** Who waits for what: a card's answer, or a program's next event. */
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly polled = new Map<string, number>()
  private readonly posting = new Set<string>()

  constructor(private readonly options: PeopleOptions) {
    this.log = options.log ?? (() => {})
    this.fetcher = options.fetcher ?? fetch
    this.db = new Database(options.db)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, program TEXT NOT NULL, key TEXT, spec TEXT NOT NULL,
        status TEXT NOT NULL, answer TEXT, ref TEXT, created INTEGER NOT NULL, note TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS asks_key ON asks (program, key) WHERE key IS NOT NULL;
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, program TEXT NOT NULL, type TEXT NOT NULL,
        data TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS posts (program TEXT NOT NULL, key TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (program, key));
    `)
    // a card's picture is kept only until the card is posted
    if (!(this.db.query('PRAGMA table_info(asks)').all() as { name: string }[]).some(c => c.name === 'picture')) this.db.exec('ALTER TABLE asks ADD COLUMN picture BLOB')
    this.db.query('DELETE FROM events WHERE at < ?').run(Date.now() - KEEP_EVENTS_MS)
    this.db.query('DELETE FROM posts WHERE at < ?').run(Date.now() - KEEP_EVENTS_MS)
  }

  /** The office bot is up (or gone): cards that could not be posted yet are posted now. */
  attach(chat: OfficeChat | null): void {
    this.chat = chat
    if (!chat) return
    for (const row of this.db.query("SELECT * FROM asks WHERE ref IS NULL AND status = 'open'").all() as Row[]) void this.post(row)
  }

  // the API

  /** A program's request, or null when it is not one of these routes. */
  async fetch(request: Request): Promise<Response | null> {
    const url = new URL(request.url)
    const path = url.pathname
    if (!/^\/(ask|events|dm|post)(\/|$)/.test(path)) return null
    const program = this.options.program(request)
    if (!program) return Response.json({ error: 'a valid program token is needed' }, { status: 401 })
    try {
      const m = request.method
      if (m === 'POST' && path === '/ask') return await this.ask(program, await body(request))
      const ask = /^\/ask\/(ask-[a-z0-9]+)(\/wait)?$/.exec(path)
      if (ask) {
        const row = this.row(ask[1]!, program)
        if (m === 'GET' && ask[2]) return Response.json(await this.waitFor(row.id, program, seconds(url)))
        if (m === 'GET') return Response.json(view(row))
        if (m === 'DELETE') return Response.json(await this.withdraw(row, String((await body(request)).note ?? '')))
      }
      if (m === 'GET' && path === '/events') return Response.json(await this.events(program, url.searchParams.get('after'), seconds(url)))
      if (m === 'POST' && path === '/dm') return Response.json(await this.dmOut(await body(request)))
      if (m === 'POST' && path === '/post') return Response.json(await this.postOut(program, await body(request)))
      if (m === 'POST' && path === '/dm/typing') {
        await this.chatOr503().typing(this.admin((await body(request)).user))
        return Response.json({ ok: true })
      }
      if (m === 'GET' && path === '/dm/file') return await this.file(program, Number(url.searchParams.get('seq')), Number(url.searchParams.get('n') ?? 0))
      return Response.json({ error: 'no such endpoint' }, { status: 404 })
    } catch (e) {
      if (e instanceof Refused) return Response.json({ error: e.message }, { status: e.status })
      this.log(`people: ${program}: ${e}`)
      return Response.json({ error: `the office bot could not do it: ${e instanceof Error ? e.message : e}` }, { status: 502 })
    }
  }

  private async ask(program: string, spec: AskSpec): Promise<Response> {
    if (this.options.noBot) throw new Refused('this office has no bot to ask people with (bot.enabled in the chart)', 503)
    checkSpec(spec, this.options.admins)
    if (spec.key !== undefined) {
      const held = this.db.query('SELECT * FROM asks WHERE program = ? AND key = ?').get(program, spec.key) as Row | null
      // the same card again (the program restarted before it heard back): the one already made
      if (held) return Response.json(view(held))
    }
    if (!spec.to && !this.options.opsChannel && this.options.admins.length === 0) throw new Refused('nowhere to post: no admins and no ops channel')
    return Response.json(await this.add(program, spec), { status: 201 })
  }

  /**
   * One of the office's own cards, to every admin: asked under a name no program has, and one at a
   * time under each name (the one still open is withdrawn).
   */
  async askAdmins(program: string, spec: AskSpec, picture?: Uint8Array): Promise<Question> {
    if (this.options.noBot || this.options.admins.length === 0) throw new Error('this office has no bot, or no admins, to ask')
    for (const row of this.db.query("SELECT * FROM asks WHERE program = ? AND status = 'open'").all(program) as Row[]) await this.withdraw(row, 'asked again')
    return this.add(program, { ...spec, to: { admins: true } }, picture)
  }

  /** Takes back one of the office's own cards: what it asked about is no longer waiting. */
  async withdrawAsked(program: string, note: string): Promise<void> {
    for (const row of this.db.query("SELECT * FROM asks WHERE program = ? AND status = 'open'").all(program) as Row[]) await this.withdraw(row, note)
  }

  private async add(program: string, spec: AskSpec, picture?: Uint8Array): Promise<Question> {
    const id = `ask-${[...randomBytes(10)].map(b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('')}`
    this.db
      .query("INSERT INTO asks (id, program, key, spec, status, created, picture) VALUES (?, ?, ?, ?, 'open', ?, ?)")
      .run(id, program, spec.key ?? null, JSON.stringify(spec), Date.now(), picture ?? null)
    const row = this.row(id, program)
    this.log(`people: ${program} asks ${id}: ${spec.title.slice(0, 80)}`)
    await this.post(row)
    return view(this.row(id, program))
  }

  /** Posts a card that has no message yet; without the bot it waits for attach(). */
  private async post(row: Row): Promise<void> {
    if (!this.chat || this.posting.has(row.id)) return
    this.posting.add(row.id)
    try {
      const chat = this.chat
      const spec = JSON.parse(row.spec) as AskSpec
      // an admin whose DMs are closed doesn't keep it from the others
      const posted = await Promise.allSettled(this.where(spec).map(to => chat.postCard(to, card(row), row.picture ?? undefined)))
      for (const p of posted) if (p.status === 'rejected') this.log(`people: could not post ${row.id}: ${p.reason}`)
      const refs = posted.flatMap(p => (p.status === 'fulfilled' ? [p.value] : []))
      if (!refs.length) return
      this.db.query('UPDATE asks SET ref = ?, picture = NULL WHERE id = ?').run(JSON.stringify(refs), row.id)
    } catch (e) {
      this.log(`people: could not post ${row.id}: ${e}`)
    } finally {
      this.posting.delete(row.id)
    }
  }

  private where(spec: AskSpec): Where[] {
    if (spec.to && 'admins' in spec.to) return this.options.admins.map(user => ({ user }))
    if (spec.to) return [spec.to]
    return [this.options.opsChannel ? { channel: this.options.opsChannel } : { user: this.options.admins[0]! }]
  }

  private async withdraw(row: Row, note: string): Promise<Question> {
    if (row.status !== 'open') return view(row)
    this.db.query("UPDATE asks SET status = 'withdrawn', note = ? WHERE id = ? AND status = 'open'").run(note.slice(0, 300) || null, row.id)
    const now = this.row(row.id)
    await this.redraw(now)
    this.wake(row.id)
    return view(now)
  }

  private async waitFor(id: string, program: string, timeout: number): Promise<Question> {
    await this.until(id, () => this.row(id, program).status !== 'open', timeout)
    return view(this.row(id, program))
  }

  /** The program's events after `after` (none given: from now on), waiting for one up to `timeout` seconds. */
  private async events(program: string, after: string | null, timeout: number): Promise<{ events: Event[]; cursor: number }> {
    const latest = () => (this.db.query('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq
    const from = after === null || after === '' ? latest() : Number(after)
    if (!Number.isInteger(from) || from < 0) throw new Refused('after is a cursor from an earlier answer')
    const read = () =>
      (this.db.query('SELECT seq, type, data FROM events WHERE program = ? AND seq > ? ORDER BY seq LIMIT 100').all(program, from) as { seq: number; type: string; data: string }[]).map(
        r => ({ seq: r.seq, type: r.type, ...JSON.parse(r.data) }) as Event,
      )
    this.polled.set(program, Date.now())
    let found = read()
    if (found.length === 0) {
      await this.until(`events:${program}`, () => read().length > 0, timeout)
      found = read()
    }
    this.polled.set(program, Date.now())
    for (const e of found) if (e.type === 'dm') e.dm.attachments = e.dm.attachments.map(({ name, type, size }) => ({ name, type, size }))
    return { events: found, cursor: found.at(-1)?.seq ?? Math.max(from, 0) }
  }

  private async dmOut(b: { user?: string; text?: string; replyTo?: string }): Promise<{ messages: string[] }> {
    const user = this.admin(b.user)
    if (typeof b.text !== 'string' || !b.text.trim()) throw new Refused('nothing to say')
    if (b.text.length > 16_000) throw new Refused('at most 16000 characters')
    return { messages: await this.chatOr503().dm(user, b.text, b.replyTo) }
  }

  /**
   * A program's message in its channel. The same key posts once: a program that did not hear back
   * asks again with it, and gets the message already there.
   */
  private async postOut(program: string, b: { text?: string; key?: string }): Promise<{ message: string }> {
    const channel = this.options.channels?.[program]
    if (!channel) throw new Refused('this program has no channel to post in', 403)
    if (typeof b.text !== 'string' || !b.text.trim()) throw new Refused('nothing to say')
    if (b.text.length > 16_000) throw new Refused('at most 16000 characters')
    if (typeof b.key !== 'string' || !b.key || b.key.length > 200) throw new Refused('key is text of at most 200 characters')
    const held = () => this.db.query('SELECT message FROM posts WHERE program = ? AND key = ?').get(program, b.key!) as { message: string } | null
    const before = held()
    if (before) return before
    const message = await this.chatOr503().say(channel, b.text, `${program}:${b.key}`)
    this.db.query('INSERT OR IGNORE INTO posts (program, key, message, at) VALUES (?, ?, ?, ?)').run(program, b.key, message, Date.now())
    this.log(`people: ${program} posted ${message}`)
    return held() ?? { message }
  }

  /** An admin to DM: the one named (it has to be an admin), else the first. */
  private admin(user: string | undefined): string {
    if (user === undefined) {
      const first = this.options.admins[0]
      if (!first) throw new Refused('there are no admins to message')
      return first
    }
    if (!this.options.admins.includes(String(user))) throw new Refused('the office bot only messages the admins')
    return String(user)
  }

  private async file(program: string, seq: number, n: number): Promise<Response> {
    const row = this.db.query("SELECT data FROM events WHERE seq = ? AND program = ? AND type = 'dm'").get(seq, program) as { data: string } | null
    const attachment = row ? (JSON.parse(row.data) as { dm: { attachments: Attachment[] } }).dm.attachments[n] : undefined
    if (!attachment) throw new Refused('no such file', 404)
    if (attachment.size > MAX_ATTACHMENT) throw new Refused('that file is too big to pass on', 413)
    const response = await this.fetcher(attachment.url)
    if (!response.ok) throw new Error(`discord answered ${response.status} for the file`)
    return new Response(response.body, { headers: { 'content-type': attachment.type || 'application/octet-stream' } })
  }

  // what the office bot hands over

  /** A sync look at a card's Review, for the modal the bot has to show at once. Null: no review to show. */
  review(id: string): Review | null {
    const row = this.db.query('SELECT * FROM asks WHERE id = ?').get(id) as Row | null
    if (!row || row.status !== 'open') return null
    return (JSON.parse(row.spec) as AskSpec).review ?? null
  }

  /**
   * An admin answered a card (a button, or the Review modal with its text). The answer to show
   * them, or null when the card itself says it (it was redrawn).
   */
  async press(id: string, choice: string, by: { id: string; name: string }, text?: string): Promise<string | null> {
    if (!this.options.admins.includes(by.id)) return 'Only the admins can answer these.'
    const row = ID.test(id) ? (this.db.query('SELECT * FROM asks WHERE id = ?').get(id) as Row | null) : null
    if (!row) return 'That card is no longer known here.'
    if (row.status === 'withdrawn') return 'That card was withdrawn.'
    if (row.status === 'answered') {
      const a = JSON.parse(row.answer!) as Answer
      return `Already answered: ${a.label}, by ${a.by.name}.`
    }
    const spec = JSON.parse(row.spec) as AskSpec
    const button = (spec.buttons ?? []).filter(answers).find(b => b.id === choice)
    const isReview = spec.review !== undefined && (spec.review.choice ?? 'review') === choice && text !== undefined
    if (!button && !isReview) return 'That button does not answer this card.'
    const answer: Answer = { choice, label: button?.label ?? spec.review?.label ?? 'Review', ...(isReview ? { text } : {}), by, at: Date.now() }
    // the first answer counts: two admins pressing at once get one answer between them
    const changed = this.db.query("UPDATE asks SET status = 'answered', answer = ? WHERE id = ? AND status = 'open'").run(JSON.stringify(answer), id).changes
    if (!changed) return this.press(id, choice, by, text)
    const now = this.row(id)
    if (spec.to && 'admins' in spec.to) this.options.onAnswer?.(row.program, spec, view(now))
    else this.event(row.program, 'answer', { ask: view(now) })
    this.log(`people: ${by.name} answered ${id} (${row.program}): ${choice}`)
    this.wake(id)
    await this.redraw(now)
    return null
  }

  /** An admin's DM to the office bot. What to tell them back, or null (a program has it). */
  dmIn(dm: Omit<Dm, 'attachments'> & { attachments: Attachment[] }): string | null {
    if (!this.options.admins.includes(dm.user.id)) return null
    const programs = this.options.dmPrograms ?? []
    if (programs.length === 0) return 'No program here takes messages. The office bot answers /wstack commands.'
    for (const program of programs) this.event(program, 'dm', { dm })
    const listening = programs.some(p => this.waiters.get(`events:${p}`)?.size || Date.now() - (this.polled.get(p) ?? 0) < LISTENING_MS)
    return listening ? null : 'No program is listening just now; it gets this message when it is back.'
  }

  // the rest

  private row(id: string, program?: string): Row {
    const row = this.db.query('SELECT * FROM asks WHERE id = ?').get(id) as Row | null
    if (!row || (program !== undefined && row.program !== program)) throw new Refused('no such card', 404)
    return row
  }

  private event(program: string, type: Event['type'], data: object): void {
    this.db.query('INSERT INTO events (program, type, data, at) VALUES (?, ?, ?, ?)').run(program, type, JSON.stringify(data), Date.now())
    this.wake(`events:${program}`)
  }

  private async redraw(row: Row): Promise<void> {
    if (!this.chat || !row.ref) return
    // one message, or one per admin; a card posted by an earlier version is not in a list
    for (const ref of [JSON.parse(row.ref) as CardRef | CardRef[]].flat()) {
      try {
        await this.chat.editCard(ref, card(row))
      } catch (e) {
        this.log(`people: could not redraw ${row.id}: ${e}`)
      }
    }
  }

  private chatOr503(): OfficeChat {
    if (!this.chat) throw new Refused('the office bot is not up (or not set up)', 503)
    return this.chat
  }

  private wake(key: string): void {
    for (const w of this.waiters.get(key) ?? []) w()
  }

  /** Waits until done() or the timeout, woken by wake(key). */
  private async until(key: string, done: () => boolean, seconds: number): Promise<void> {
    const end = Date.now() + seconds * 1000
    while (!done() && Date.now() < end) {
      await new Promise<void>(resolve => {
        const set = this.waiters.get(key) ?? new Set()
        this.waiters.set(key, set)
        const wake = () => {
          clearTimeout(timer)
          set.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, Math.max(0, end - Date.now()))
        set.add(wake)
      })
    }
  }
}

function view(row: Row): Question {
  const spec = JSON.parse(row.spec) as AskSpec
  return {
    id: row.id,
    status: row.status,
    title: spec.title,
    created: row.created,
    ...(row.answer ? { answer: JSON.parse(row.answer) as Answer } : {}),
    ...(row.note ? { note: row.note } : {}),
  }
}

/** What the bot draws for a card. */
function card(row: Row): Card {
  const spec = JSON.parse(row.spec) as AskSpec
  const answer = row.answer ? (JSON.parse(row.answer) as Answer) : null
  const outcome =
    row.status === 'answered' && answer
      ? `**${answer.label}**, by ${answer.by.name} <t:${Math.floor(answer.at / 1000)}:R>${answer.text !== undefined && spec.review?.text && answer.text !== spec.review.text ? ' (edited)' : ''}${answer.text !== undefined && spec.review?.text === '' ? `: ${answer.text}` : ''}`
      : row.status === 'withdrawn'
        ? `Withdrawn${row.note ? `: ${row.note}` : ''}`
        : undefined
  return { id: row.id, title: spec.title, body: spec.body ?? '', buttons: spec.buttons ?? [], ...(spec.review ? { review: spec.review } : {}), status: row.status, ...(outcome ? { outcome } : {}) }
}

async function body(request: Request): Promise<any> {
  const text = await request.text()
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw new Refused('the body is JSON')
  }
}

function seconds(url: URL): number {
  const n = Number(url.searchParams.get('timeout') ?? MAX_WAIT_SECONDS)
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_WAIT_SECONDS, n)) : MAX_WAIT_SECONDS
}
