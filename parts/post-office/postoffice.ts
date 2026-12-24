/**
 * The post office: every agent's Discord connection, record and delivery rules, in one process
 * (the manager's), with each agent's session reached over its link (link.ts).
 *
 * Each agent has a mailbox here: the harness (core.ts) exactly as it runs inside an agent's own
 * container, with that agent's bot, record and config. What it hands to the session goes over the
 * link instead of into a local session, and the agent's tools come back over the link as calls. So
 * the rules for what reaches whom are unchanged; only where they run has moved. The agent's
 * process keeps the session and everything about it (handoffs, Remote Control, permission prompts,
 * its timers), and holds no Discord token.
 *
 * While an agent's link is down, its mailbox is parked: messages wait in the record with the parked
 * reaction, and the bot says it is restarting. Anything handed over just before the link dropped
 * is kept until the agent acknowledges it, and sent again when it comes back.
 */

import type { BlindJobs } from './blind-jobs.ts'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { pollHandovers, routing, type ManagerService } from './agent.ts'
import { notesAfter, type PatchNote } from './announce.ts'
import type { Config } from '@wstack/common/config.ts'
import { Core } from './core.ts'
import { Mux, type Lines } from './lines.ts'
import type { AgentCall, Computers } from './computers.ts'
import { AgentLink, LinkServer, type Outbox } from '@wstack/common/link.ts'
import { Senders } from './senders.ts'
import { stopGate } from '@wstack/common/stopgate.ts'
import { Store } from '@wstack/common/store.ts'
import { callTool, instructions, toolList } from './tools.ts'
import type { Web } from './web.ts'
import { noLog, type Attrs, type OfficeLog } from './office-log.ts'
import type { Desktops } from './desktops.ts'
import type { Notification, PermissionRequest, SessionState, Transport, Upload } from '@wstack/common/types.ts'

/** What the post office hands to an agent's session. */
export type Delivery = { notification: Notification } | { say: { from: string; text: string } }

export type MailboxSpec = {
  /** The agent's short id (the one its link token signs in as). */
  id: string
  /** Its harness config, with its bot token. stateDir is set by the post office. */
  config: Config
  /** The token the agent's link signs in with. */
  linkToken: string
}

export type PostOfficeOptions = {
  mailboxes: MailboxSpec[]
  /** Where each mailbox keeps its record and outbox: <dir>/<id>. */
  dir: string
  /** The agent's Discord connection; a fake in tests. */
  transportFor: (config: Config) => Transport
  /** How long a link may be down before the mailbox parks (a reconnect is usually quicker). */
  awayAfterMs?: number
  /**
   * Programs that may send an agent a message (a watcher, the idle nudge, a schedule), each with
   * its own token. The token decides who the message is from: a program cannot claim to be another.
   */
  programs?: { name: string; token: string }[]
  /**
   * Lines with agents outside the office (lines.ts): with them, each mailbox's transport is its
   * Discord one and its lines together.
   */
  lines?: Lines
  /**
   * The manager this post office runs in: the mailboxes ask its router and its supervisor by calling
   * it. Without it, a mailbox asks the manager its config names (`router`) over HTTP, as a harness in
   * an agent's own container does.
   */
  manager?: ManagerService
  /** The office's patch notes, which every agent is handed once (announce.ts). */
  patchNotes?: PatchNote[]
  /** context.dev, for web_read (web.ts): without it, agents don't get the tool. */
  web?: Web
  /** People's own computers, where agents may run commands (computers.ts). */
  computers?: Computers
  /** The agents' desktops (desktops.ts): the cards about them. Without it, agents don't get those tools. */
  desktops?: Desktops
  /** Blind research runs (blind-jobs.ts), for the agents with them on (their ids). */
  blind?: { jobs: BlindJobs; agents: string[] }
  /** Told when an agent's link has been down this long (default 5 min): its session may need an admin. */
  onLongAway?: (mailbox: Mailbox, downForMs: number) => void
  longAwayMs?: number
  /** agent: whose mailbox the line is about, if it is about one. */
  log?: (line: string, agent?: string) => void
  /** The office's logs (office-log.ts), when they are on. */
  logs?: OfficeLog & { follow(agent: string, store: Store): void }
}

/** The outbox kept on disk, so a restart of the post office loses nothing either. */
export class SqliteOutbox implements Outbox {
  private db: Database
  constructor(path: string) {
    this.db = new Database(path)
    this.db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
  }
  add(data: unknown): number {
    return (this.db.query('INSERT INTO outbox (data) VALUES (?) RETURNING seq').get(JSON.stringify(data)) as { seq: number }).seq
  }
  pending(): { seq: number; data: unknown }[] {
    return (this.db.query('SELECT seq, data FROM outbox ORDER BY seq').all() as { seq: number; data: string }[]).map(r => ({ seq: r.seq, data: JSON.parse(r.data) }))
  }
  ack(seq: number): void {
    this.db.query('DELETE FROM outbox WHERE seq <= ?').run(seq)
  }
}

/** Told to the agent with its tools: messages from programs come in as their own kind. */
export const LOCAL_NOTE =
  '\n\nA <channel source="local"> message comes from a program on your own machine (a watcher or start script), not from Discord: act on it as its text says; it needs no outcome on Discord.'

/** Told to the agent once a computer has joined (computers.ts). */
export const COMPUTERS_NOTE =
  "\n\nPeople in this office let agents work on their own computers, through the wstack command in your shell: `wstack on` lists the computers and their projects, and `wstack on <computer> run -C <project> --reason \"why\" -- <command>` runs a command in one, with its output and exit code; `wstack on <computer> chat -C <project> \"...\"` starts a Claude Code conversation there, or goes on with one (`wstack on help` has the rest). The computer decides about each request by its owner's rules: say it again more simply when it tells you to, and an admin is asked if that doesn't help. Any other refusal is the owner's: don't look for another way to the same thing, ask them."

/** How far back an admin's words go along with what an agent asks of a computer, and how many. */
const ADMIN_WORDS = { ms: 24 * 3_600_000, messages: 5, characters: 2000 }

export class Mailbox {
  readonly store: Store
  readonly core: Core
  readonly link: AgentLink
  readonly transport: Transport
  private awayTimer: ReturnType<typeof setTimeout> | null = null
  private longTimer: ReturnType<typeof setTimeout> | null = null
  onLongAway: ((downForMs: number) => void) | null = null
  longAwayMs = 5 * 60_000
  /** The office's patch notes (the values' patchNotes): each is handed to the agent once. */
  patchNotes: PatchNote[] = []
  private ticker: ReturnType<typeof setInterval> | null = null
  private handovers: ReturnType<typeof setInterval> | null = null
  private started = false
  /** The agent has signed in since this mailbox opened, so the mailbox knows what its session is doing. */
  private signedIn = false
  /** The link has been down longer than a reconnect takes. */
  private away = false
  /** The agent said its pod is shutting down (parked), and has not said otherwise since. */
  private parked = false
  private readonly manager: ManagerService | null
  /** Blind runs' Jobs, when this agent has them on. */
  blind: BlindJobs | null = null
  /** What was handed over and not taken yet, for the office's logs. */
  private readonly untaken = new Map<number, { at: number; attrs: Attrs }>()
  /** What the logs were last told of the session, and since when the link has been down. */
  private saidSession = ''
  private downSince: number | null = null
  /** People's own computers, when the office has them. */
  computers: Computers | null = null

  constructor(
    readonly id: string,
    readonly config: Config,
    transport: Transport,
    private readonly awayAfterMs: number,
    private readonly log: (line: string) => void,
    manager?: ManagerService,
    private readonly web: Web | null = null,
    private readonly logs: OfficeLog = noLog,
    private readonly desktops: Desktops | null = null,
  ) {
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })
    this.store = new Store(join(config.stateDir, 'record.sqlite'))
    this.transport = transport
    this.link = new AgentLink(id, new SqliteOutbox(join(config.stateDir, 'outbox.sqlite')), log)
    const link = this.link
    const acked = link.onAck
    link.onAck = seq => {
      acked?.(seq)
      for (const [n, handed] of this.untaken) if (n <= seq) this.took(n, handed)
    }
    this.manager = manager ?? null
    const startAfresh = (reason: string) => void link.call('start-afresh', { reason }).catch(e => log(`start afresh: ${e}`))
    this.core = new Core({
      config,
      store: this.store,
      transport,
      log,
      office: this.id,
      ...(this.manager ? routing(this.manager, () => transport.me().id, startAfresh, log) : {}),
      emit: notification => {
        const { kind, message_id, chat_id } = notification.meta
        const seq = this.deliver({ notification }, { kind: kind ?? 'message', message_id, chat_id })
        log(`handed over ${notification.meta.kind ?? 'message'} ${notification.meta.message_id ?? ''} as #${seq}${link.connected ? '' : ' (kept until the agent is back)'}`)
      },
      hold: () => this.hold(),
      permissionAnswer: (requestId, allow) => {
        this.logs.note('permission_answered', this.id, { request_id: requestId, allowed: allow })
        link.emit('permission-answer', { requestId, allow })
      },
    })
    this.handle()
  }

  /** Hands the session something, kept until it takes it. attrs: what the logs say of it. */
  deliver(delivery: Delivery, attrs: Attrs): number {
    const seq = this.link.deliver(delivery)
    const handed = { at: Date.now(), attrs: { ...attrs, linked: this.link.connected } }
    this.untaken.set(seq, handed)
    this.logs.note('handed_over', this.id, handed.attrs, { id: `${seq}`, at: handed.at })
    return seq
  }

  private took(seq: number, { at, attrs }: { at: number; attrs: Attrs }): void {
    this.untaken.delete(seq)
    this.logs.note('handed_over', this.id, { ...attrs, taken_ms: Date.now() - at }, { id: `${seq}`, at })
  }

  private handle(): void {
    const { link, core, store, config } = this
    // signing in says what the session is doing
    link.handle('hello', async (state?: SessionState) => {
      if (state) this.heard(state)
      this.signedIn = true
      this.look()
      return hello()
    })
    const hello = () => ({
      agent: this.id,
      bot: this.transport.me(),
      tools: toolList(config, this.manager !== null, this.web !== null, this.desktops?.of(this.id) ?? null),
      instructions: instructions(config, this.manager !== null, this.web !== null, this.desktops?.of(this.id) ?? null) + LOCAL_NOTE + (this.computers?.any() ? COMPUTERS_NOTE : ''),
    })
    link.handle('tool', async ({ name, args, files }: { name: string; args?: Record<string, unknown>; files?: Upload[] }) => {
      const at = Date.now()
      const result = await callTool(core, name, args, {
        uploads: files,
        inbox: join(config.stateDir, 'inbox'),
        ...(this.web ? { web: { read: (url, opts) => this.web!.read(this.id, url, opts), usage: () => this.web!.usage(this.id) } } : {}),
        ...(this.desktops?.of(this.id) ? { desktop: { ask: (kind, text, picture) => this.desktops!.ask(this.id, kind, text, picture) } } : {}),
      })
      const said = result.isError ? result.content.map(c => ('text' in c ? c.text : '')).join('\n') : undefined
      const arg = (key: string) => (typeof args?.[key] === 'string' ? args[key] : undefined)
      this.logs.note('tool', this.id, { tool: name, ms: Date.now() - at, failed: result.isError === true, error: said?.slice(0, 1000), chat_id: arg('chat_id'), message_id: arg('message_id') ?? arg('reply_to') }, { at })
      return result
    })
    link.handle('attachments', ({ chatId, messageId }: { chatId: string; messageId: string }) => core.attachmentsOf(chatId, messageId))
    link.handle('read', ({ messageId }: { messageId: string }) => {
      this.logs.note('read', this.id, { message_id: messageId }, { id: messageId })
      return core.markRead(messageId)
    })
    link.handle('ask-permission', ({ request }: { request: PermissionRequest }) => {
      this.logs.note('permission_asked', this.id, { request_id: request.requestId, tool: request.toolName, description: request.description }, { id: request.requestId })
      return core.askPermission(request)
    })
    link.handle('stop-gate', ({ alreadyBlocked }: { alreadyBlocked: boolean }) => stopGate(store, Date.now(), alreadyBlocked) ?? {})
    link.handle('fresh-start', ({ marker }: { marker: string }) => core.announceFreshStart(marker))
    // blind research runs: the desk keeps them and serves their gateway; here they become pods
    link.handle('blind', async ({ op, runs, gateway, ids }: { op: 'start' | 'stop'; runs?: { id: string; token: string }[]; gateway?: string; ids?: string[] }) => {
      if (!this.blind) throw new Error('blind runs are off for this agent')
      if (op === 'start') await this.blind.start(this.id, runs ?? [], gateway ?? '')
      else if (op === 'stop') await this.blind.stop(this.id, ids ?? [])
      else throw new Error(`no blind ${op}`)
      return {}
    })
    // a command on someone's computer. What the admins said lately is read here, from the record:
    // the computer's check weighs it, so it can't be the agent's word
    link.handle('computers', (call: AgentCall) => {
      if (!this.computers) throw new Error('no computers here')
      const words = () =>
        store.adminWords(Date.now() - ADMIN_WORDS.ms, ADMIN_WORDS.messages).map(m => ({ by: m.authorName, text: m.content.slice(0, ADMIN_WORDS.characters), at: m.createdAt }))
      return this.computers.agent({ id: this.id, name: this.transport.me().name || this.id }, words, call)
    })
    // the session's state, whole: as an event whenever it changes, and as a call when its pod
    // starts shutting down, so that it knows the mailbox has heard before it ends its session
    link.on('session', (state: SessionState) => this.heard(state))
    link.handle('session', (state: SessionState) => this.heard(state))
  }

  /**
   * What the agent's process says its session is doing. The harness reads it from the record, where
   * a session host next to it would have written it (session-host.ts).
   */
  private heard(state: SessionState): void {
    const { store } = this
    const { session: { state: doing = undefined, error = undefined } = {}, limitedUntil, parked } = state
    const limited = limitedUntil ? new Date(limitedUntil).toISOString() : undefined
    const said = JSON.stringify([doing, error, limited, parked])
    if (said !== this.saidSession) this.logs.note('session', this.id, { state: doing, error, limited_until: limited, parked })
    this.saidSession = said
    if (state.session) {
      store.setFact('hook_seen', String(state.session.at))
      store.setFact('session', JSON.stringify({ ...state.session, hook: true }))
    }
    if (state.failedTurnStart !== undefined) store.setFact('failed_turn_start', String(state.failedTurnStart))
    if (state.alive !== undefined) store.setFact('alive', String(state.alive))
    if (state.limitedUntil !== undefined) store.setFact('limited_until', String(state.limitedUntil))
    if (state.parked === this.parked) return
    this.parked = state.parked
    this.look()
  }

  /**
   * The office's notes the agent has not been told yet, as a local message from wstack: kept until
   * it takes it, like any delivery, so an agent that is away gets them when it is back. Called as
   * the mailbox opens, whether or not Discord is reachable.
   */
  tellNotes(): void {
    const told = Number(this.store.getFact('patch_note') ?? 0)
    const notes = notesAfter(this.patchNotes, told)
    if (!notes) return
    this.deliver({ say: { from: 'wstack', text: `What changed in the office since you were last told:\n${notes.text}` } }, { kind: 'local', from: 'wstack' })
    this.store.setFact('patch_note', String(notes.highest))
    this.log(`patch notes up to ${notes.highest} handed over`)
  }

  /** Has the harness look again now, when what holds it back may have changed. */
  private look(): void {
    if (this.started) void this.core.tick().catch(e => this.log(`tick failed: ${e}`))
  }

  /**
   * Why nothing is handed to this agent's session just now, or null: worked out from what is so,
   * never set. The agent said its pod is shutting down (and it says so again each time it signs
   * in, so a link that drops or a post office that restarts does not forget it); it has not signed
   * in yet since this mailbox opened; or its link has been down longer than a reconnect takes.
   */
  hold(): string | null {
    if (this.parked) return 'Restarting: back soon'
    if (!this.signedIn) return 'Starting up: back soon'
    return this.away ? 'Restarting: back soon' : null
  }

  async start(): Promise<void> {
    await this.core.start()
    this.started = true
    await this.core.tick()
    this.ticker = setInterval(() => void this.core.tick().catch(e => this.log(`tick failed: ${e}`)), 1000)
    if (this.manager) this.handovers = pollHandovers(this.core, this.manager, () => this.transport.me().id, this.log)
  }

  /** The agent's link came up or went down. */
  linkChanged(up: boolean): void {
    this.logs.note('link', this.id, { up, down_ms: up && this.downSince !== null ? Date.now() - this.downSince : undefined })
    this.downSince = up ? null : Date.now()
    for (const t of [this.awayTimer, this.longTimer]) if (t) clearTimeout(t)
    this.awayTimer = this.longTimer = null
    this.away = false
    if (up) return
    this.awayTimer = setTimeout(() => {
      if (this.link.connected) return
      this.away = true
      this.look()
    }, this.awayAfterMs)
    this.longTimer = setTimeout(() => {
      if (!this.link.connected) this.onLongAway?.(this.longAwayMs)
    }, this.longAwayMs)
  }

  /** What the manager's bot shows of this mailbox. */
  state(): { linked: boolean; parked: boolean; open: number; session: string | null; limitedUntil?: number } {
    let session: string | null = null
    try {
      session = (JSON.parse(this.store.getFact('session') ?? 'null') as { state?: string } | null)?.state ?? null
    } catch {}
    const limitedUntil = Number(this.store.getFact('limited_until') ?? 0)
    return {
      linked: this.link.connected,
      parked: this.core.isParked(),
      open: this.core.openForPeople().length,
      session,
      ...(limitedUntil > Date.now() ? { limitedUntil } : {}),
    }
  }

  async stop(): Promise<void> {
    for (const t of [this.ticker, this.handovers]) if (t) clearInterval(t)
    for (const t of [this.awayTimer, this.longTimer]) if (t) clearTimeout(t)
    await this.core.stop()
  }
}

export class PostOffice {
  readonly mailboxes = new Map<string, Mailbox>()
  readonly links = new Map<string, AgentLink>()
  readonly server: LinkServer
  private readonly log: (line: string, agent?: string) => void
  private readonly senders = new Senders()

  constructor(options: PostOfficeOptions) {
    const log = (this.log = options.log ?? (() => {}))
    const senders = this.senders
    for (const spec of options.mailboxes) {
      const config = { ...spec.config, stateDir: join(options.dir, spec.id) }
      const mailboxLog = (line: string) => log(line, spec.id)
      const discord = options.transportFor(config)
      const transport = options.lines ? new Mux(discord, options.lines.transportFor(spec.id)) : discord
      const mailbox = new Mailbox(spec.id, config, transport, options.awayAfterMs ?? 15_000, mailboxLog, options.manager, options.web ?? null, options.logs, options.desktops ?? null)
      if (options.logs) options.logs.follow(spec.id, mailbox.store)
      else mailbox.store.keepUnsent(false)
      // every agent that can read a chat has heard of it, so each mailbox knows its own chats
      mailbox.core.who.agentsIn = chat => [...this.mailboxes.values()].filter(m => m.store.channel(chat)).length
      if (options.longAwayMs) mailbox.longAwayMs = options.longAwayMs
      if (options.patchNotes) {
        mailbox.patchNotes = options.patchNotes
        mailbox.tellNotes()
      }
      if (options.onLongAway) mailbox.onLongAway = ms => options.onLongAway!(mailbox, ms)
      if (options.blind?.agents.includes(spec.id)) mailbox.blind = options.blind.jobs
      mailbox.computers = options.computers ?? null
      this.mailboxes.set(spec.id, mailbox)
      this.links.set(spec.id, mailbox.link)
      senders.add(spec.linkToken, { kind: 'agent', name: spec.id })
    }
    for (const p of options.programs ?? []) senders.add(p.token, { kind: 'program', name: p.name })
    // a line is to an agent by its id, or by the name its bot goes by
    options.lines?.setAgents(() =>
      [...this.mailboxes.values()].map(m => {
        const me = m.transport.me()
        return { id: m.id, name: me.name || m.id, botId: me.id || m.id }
      }),
    )
    this.server = new LinkServer(this.links, token => senders.who(token, 'agent')?.name ?? null, log, (agent, up) => this.mailboxes.get(agent)?.linkChanged(up))
  }


  /** For programs (GET /agents, with a program token): each agent and what its session is doing. */
  agents(request: Request): Response {
    if (!this.senders.bearer(request, 'program')) return Response.json({ error: 'a valid program token is needed' }, { status: 401 })
    return Response.json(
      [...this.mailboxes.values()].map(d => ({ id: d.id, name: d.transport.me().name || d.id, ...d.state() })),
    )
  }

  /**
   * A program's message to an agent, handed to its session as a local message from that program.
   * Kept until the agent takes it, like any delivery. For POST /say: the bearer token says which
   * program it is.
   */
  async say(request: Request): Promise<Response> {
    const from = this.senders.bearer(request, 'program')?.name
    if (!from) return Response.json({ error: 'a valid program token is needed' }, { status: 401 })
    const body = (await request.json().catch(() => ({}))) as { agent?: string; text?: string }
    const mailbox = body.agent ? this.mailboxes.get(body.agent) : undefined
    if (!mailbox) return Response.json({ error: `no agent ${JSON.stringify(body.agent ?? '')} here` }, { status: 404 })
    if (!body.text?.trim()) return Response.json({ error: 'nothing to say' }, { status: 400 })
    return Response.json(this.tell(mailbox.id, from, body.text))
  }

  /** Hands an agent's session a local message from `from`, kept until the agent takes it. */
  tell(id: string, from: string, text: string): { seq: number; delivered: boolean } {
    const mailbox = this.mailboxes.get(id)
    if (!mailbox) throw new Error(`no agent ${JSON.stringify(id)} here`)
    const seq = mailbox.deliver({ say: { from, text } }, { kind: 'local', from })
    this.log(`a message from ${from} as #${seq}${mailbox.link.connected ? '' : ' (kept until the agent is back)'}`, mailbox.id)
    return { seq, delivered: mailbox.link.connected }
  }

  /** The program a request's bearer token belongs to, or null. */
  program(request: Request): string | null {
    return this.senders.bearer(request, 'program')?.name ?? null
  }

  /**
   * Starts every mailbox: its bot connects and reads what it missed. One that fails (Discord down, a
   * bad token) is tried again a minute later, and leaves the others alone.
   */
  async start(): Promise<void> {
    const attempt = (d: Mailbox): Promise<void> =>
      d.start().catch(e => {
        this.log(`could not start (${e}); trying again in a minute`, d.id)
        if (!this.stopped) this.retries.push(setTimeout(() => void attempt(d), 60_000))
      })
    await Promise.all([...this.mailboxes.values()].map(attempt))
  }

  private stopped = false
  private retries: ReturnType<typeof setTimeout>[] = []

  async stop(): Promise<void> {
    this.stopped = true
    for (const r of this.retries) clearTimeout(r)
    await Promise.all([...this.mailboxes.values()].map(d => d.stop()))
  }
}
