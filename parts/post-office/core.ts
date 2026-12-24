/**
 * The core: what happens to a message between the chat platform and the agent's session.
 *
 * Every message heard is recorded. Each one is classified (who sent it, who it was for), then
 * either handed to the session, held a little so the agent sees what others answered first, or
 * kept as context for the next delivery. A delivered message stays open until it has an outcome
 * (a reply, or the agent marking it), and people see where it is from the reactions on it.
 *
 * Nothing here talks to Discord or to Claude Code directly: the transport and `emit` do, so the
 * whole of it runs in tests with a fake transport and a clock that is moved by hand.
 *
 * This file starts up, hears, and decides at each tick what happens next. The rest is done by
 * the parts it holds: who a message is from and for (classify.ts), what the session is doing
 * (watch.ts), what goes out to a chat (outbox.ts), handing messages over and what follows
 * (handover.ts), and what the agent can do with its tools (actions.ts).
 */

import { Actions, type PaperCut } from './actions.ts'
import { Classifier } from './classify.ts'
import type { Config } from '@wstack/common/config.ts'
import { LOOP_SHOWN, loopNotice, type LoopRequest, type LoopVerdict } from '@wstack/router/loops.ts'
import type { SelectRequest } from '@wstack/router/router.ts'
import { attr, bodyText, clock, contextLine, excerpt, neutral, place, roleWord } from '@wstack/common/format.ts'
import { Handover } from './handover.ts'
import { Outbox } from './outbox.ts'
import { idAfter, noteOf, textOf, type Note, type Row, type Store } from '@wstack/common/store.ts'
import {
  isPerson, type Addressed, type ChannelInfo, type MessageState, type Msg, type Notification, type PermissionRequest,
  type Reaction, type SenderKind, type Transport,
} from '@wstack/common/types.ts'
import { SessionWatch } from './watch.ts'

export type { PaperCut } from './actions.ts'
export type { Session } from './watch.ts'

/** "yes abcde" / "no abcde": an answer to a permission prompt, as Claude Code's relay defines it. */
export const PERMISSION_REPLY = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

/** Most missed messages per channel delivered on their own after downtime; older ones become context. */
const MISSED_DELIVERIES = 10

/** Asks the shared router which agents a message is for. Null when it cannot be reached. */
export type Selector = (request: SelectRequest) => Promise<{ wake: string[]; reading?: string; loop?: string; attachments?: string } | null>

/**
 * Tells the router this agent passed a message, and returns who it went to next: an agent's
 * name, or null when every agent has had it. `reasons` are everyone's reasons so far.
 */
export type Passer = (request: { message: string; agent: string; reason: string; suggest?: string; addressed?: boolean }) => Promise<{ next: string | null; reasons: string[]; stillHeld?: boolean } | null>

export type CoreOptions = {
  config: Config
  store: Store
  transport: Transport
  emit: (notification: Notification) => void
  permissionAnswer?: (requestId: string, allow: boolean) => void
  selector?: Selector
  /** Passes a message on through the router. */
  passer?: Passer
  /**
   * Why the session is away just now, in words for the bot's status, or null when it is there:
   * parked while its pod stops, a link that is down. Asked at every tick. While it is away nothing is
   * handed over (see SessionWatch.holding).
   */
  hold?: () => string | null
  /** The agent's id in the office, which /wstack's commands take: named when it has to be signed in again. */
  office?: string
  /** Tells the manager, if there is one, what has happened to this session. */
  report?: (event: 'failed', error?: string) => void
  /** Previews of a message's files, for one the router did not read (it names this agent, a DM). */
  /** How long a message's files being read may hold up the messages after it; for the tests. */
  filesHoldMs?: number
  previewer?: (attachments: { id?: string; name: string; type: string; size: number; url?: string }[]) => Promise<string | null>
  /** Has the manager look at a long exchange among agents (router/loops.ts); its word comes to loopSeen. */
  loops?: (request: LoopRequest) => void
  now?: () => number
  log?: (line: string) => void
}

export class Core {
  /** Who a message is from, whom it is for, and what happens to it first (classify.ts). */
  readonly who: Classifier
  /** What the session is doing, and whether it is away (watch.ts). */
  private watch: SessionWatch
  /** What goes out to a chat on the agent's behalf (outbox.ts). */
  private outbox: Outbox
  /** Handing messages to the session, and what follows (handover.ts). */
  private handover: Handover
  /** What the agent can do with its tools (actions.ts). */
  private actions: Actions
  private config: Config
  private store: Store
  private transport: Transport
  private emit: (notification: Notification) => void
  private permissionAnswer: (requestId: string, allow: boolean) => void
  private now: () => number
  private log: (line: string) => void
  private selector: Selector | null
  private loops: ((request: LoopRequest) => void) | null
  /** Messages deleted while being recorded. */
  private goneEarly = new Set<string>()
  /** When start() began. */
  private startedAt = 0
  /** Why nothing was handed over at the last tick, to tell when that changes. */
  private heldFor: string | null = null
  /** Messages being recorded right now. */
  private inFlight = new Map<string, Promise<void>>()
  /**
   * What arrived live during a catch-up, in order: messages, edits and deletes. They wait here so
   * they cannot move a chat's read position past what was missed.
   */
  private held: Array<{ msg: Msg; edit?: true } | { deleted: [string, string] }> | null = null
  private ticking: Promise<void> = Promise.resolve()
  /**
   * Messages with files the router is being asked about. It has the files read first, and a long
   * voice memo takes minutes: until it has answered, or failed to, they are nobody's yet, however
   * long their wait for it (ROUTER_WAIT_MS) has been over.
   */
  private atRouter = new Set<string>()
  /** Permission prompts still waiting, by request id, with the tool each is for. */
  private pendingPermissions = new Map<string, string>()
  /** The names of the people and agents this agent knows, by id. */
  private roster = new Map<string, string>()

  constructor(options: CoreOptions) {
    this.config = options.config
    this.store = options.store
    this.transport = options.transport
    this.emit = options.emit
    this.permissionAnswer = options.permissionAnswer ?? (() => {})
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
    this.selector = options.selector ?? null
    this.loops = options.loops ?? null
    this.who = new Classifier(this.config, this.store, this.transport, this.now, this.log)
    this.watch = new SessionWatch(this.config, this.store, this.now, options.hold ?? null)
    this.outbox = new Outbox(this.config, this.store, this.transport, this.now, this.log)
    const channelOf = (id: string) => this.channelOf(id)
    const { config, store, transport, emit, now, log, watch, outbox } = this
    this.handover = new Handover({
      config, store, transport, emit, watch, outbox, channelOf, now, log,
      who: this.who,
      previewer: options.previewer ?? null,
      report: options.report ?? null,
      office: options.office ?? null,
      passing: Boolean(options.passer),
      atRouter: id => this.atRouter.has(id),
      again: () => void this.tick(),
      filesHoldMs: options.filesHoldMs,
    })
    this.actions = new Actions({
      config, store, transport, watch, outbox, channelOf, now, log,
      who: this.who,
      roster: this.roster,
      passer: options.passer ?? null,
    })
  }

  private get selfId(): string {
    return this.transport.me().id
  }

  /** Adds to what is kept with a message for its hand-over. */
  private annotate(id: string, note: Note): void {
    const row = this.store.get(id)
    if (row) this.store.setNote(id, { ...noteOf(row), ...note })
  }

  /** A channel's name, for the mentions of channels in text the agent reads. */
  private channelName = (id: string): string | null => this.store.channel(id)?.name ?? null

  // ---------------------------------------------------------------- starting up

  /** Connects, then reads everything said while this agent was not listening. */
  async start(): Promise<void> {
    this.startedAt = this.now()
    this.held = []
    await this.transport.start({
      onMessage: msg => {
        if (this.held) this.held.push({ msg })
        else void this.onMessage(msg).catch(e => this.log(`message ${msg.id} failed: ${e}`))
      },
      onReconnect: () => void this.reconnected().catch(e => this.log(`catch-up after reconnect failed: ${e}`)),
      // edits and deletes wait with the messages during a catch-up, so they apply in the order they came
      onEdit: msg => {
        if (this.held) this.held.push({ msg, edit: true })
        else void this.onEdit(msg).catch(e => this.log(`edit ${msg.id} failed: ${e}`))
      },
      onDelete: (channelId, messageId) => {
        if (this.held) this.held.push({ deleted: [channelId, messageId] })
        else this.onDelete(channelId, messageId)
      },
      onReaction: reaction => void this.onReaction(reaction).catch(e => this.log(`reaction failed: ${e}`)),
      onPermissionAnswer: (requestId, allow, userId, note, userName) => {
        if (!this.config.admins.includes(userId)) return
        const tool = this.pendingPermissions.get(requestId.toLowerCase()) ?? 'a tool'
        this.pendingPermissions.delete(requestId.toLowerCase())
        this.permissionAnswer(requestId, allow)
        // what they wrote with the answer reaches the agent as a message of its own, since the
        // answer itself can only say yes or no
        if (note?.trim()) {
          const name = userName ?? this.roster.get(userId) ?? 'The admin'
          this.adminAnswered('permission_note', { id: userId, name }, allow ? 'allowed' : 'denied', `${name} ${allow ? 'allowed' : 'denied'} your request to use ${tool}, and wrote:\n${note.trim()}`)
        }
      },
    })
    try {
      const known = await this.transport.names([...this.config.admins, ...this.config.members, ...this.config.agents])
      for (const [id, name] of Object.entries(known)) this.roster.set(id, name)
    } catch (e) {
      this.log(`could not look up names: ${e}`)
    }
    // a DM with each person on the team exists from the start, so the agent can write first and
    // so DMs sent while it was down are found when catching up
    for (const userId of [...this.config.admins, ...this.config.members]) {
      try {
        const info = await this.transport.channel(await this.transport.openDm(userId))
        if (info) this.store.saveChannel(info)
      } catch (e) {
        this.log(`no DM with ${userId}: ${e}`)
      }
    }
    await this.catchUp()
    await this.release()
  }

  /** Handles what arrived live during a catch-up, in the order it came. */
  private async release(): Promise<void> {
    const held = this.held ?? []
    this.held = null
    // a message deleted before it was handed over is kept only as a deleted message
    const gone = new Set(held.flatMap(e => ('deleted' in e ? [e.deleted[1]] : [])))
    for (const e of held) {
      if ('deleted' in e) this.onDelete(e.deleted[0], e.deleted[1])
      else if (gone.has(e.msg.id) && !this.store.get(e.msg.id)) continue
      else if (e.edit) await this.onEdit(e.msg).catch(err => this.log(`edit ${e.msg.id} failed: ${err}`))
      else await this.onMessage(e.msg).catch(err => this.log(`message ${e.msg.id} failed: ${err}`))
    }
  }

  /** The connection was made anew: whatever was said in between has to be fetched. */
  private async reconnected(): Promise<void> {
    if (this.held) return
    this.held = []
    this.handover.resetPresence()
    try {
      await this.catchUp()
    } finally {
      await this.release()
    }
  }

  /**
   * For every channel listened in: fetch what came after the last message recorded, in order.
   * A channel never seen before gets its recent history recorded without being delivered, so
   * the first start does not replay old conversations at the agent.
   */
  async catchUp(): Promise<void> {
    let missed = 0
    const channels = await this.transport.listChannels()
    // the platform does not list DMs: the ones this agent has had are in its record
    for (const dm of this.store.channels()) {
      if (dm.kind === 'dm' && !channels.some(c => c.id === dm.id)) channels.push(dm)
    }
    // when this agent was last known to be running: anything newer in a chat it has no record
    // of (a thread or forum post opened while it was down) was missed, not old history
    // never alive before: what came after this start began is live, not old history
    const aliveAt = Number(this.store.getFact('alive_at') ?? 0) || this.startedAt
    for (const channel of channels) {
      this.store.saveChannel(channel)
      if (channel.kind === 'forum') continue // its posts are chats of their own
      const last = this.store.lastSeen(channel.id)
      try {
        let fresh: Msg[]
        if (!last) {
          const recent = await this.transport.history(channel.id, { limit: 30 })
          await this.who.checkAuthors(recent)
          const old = recent.filter(m => m.createdAt <= aliveAt)
          for (const msg of old) this.record(msg, 'recorded', null, false)
          fresh = recent.filter(m => !old.includes(m))
        } else {
          const found: Msg[] = []
          let after = last
          let more = true
          while (more && found.length < this.config.timing.catchUpLimit) {
            const page = await this.transport.history(channel.id, { after, limit: 100 })
            if (page.length === 0) break
            found.push(...page)
            after = page[page.length - 1]!.id
            more = page.length >= 100
          }
          if (more) {
            // too much was missed to read it all: skip to the newest, which matters most
            const newest = await this.transport.history(channel.id, { limit: 100 })
            const have = new Set(found.map(m => m.id))
            const skipped = newest.filter(m => !have.has(m.id) && idAfter(m.id, after))
            if (skipped.length > 0) this.log(`catch-up of ${channel.id}: more than ${found.length} missed, older ones in the middle were skipped`)
            found.push(...skipped)
          }
          fresh = found.filter(m => !this.store.has(m.id))
        }
        // only the newest few are delivered on their own; the rest are context for them
        await this.who.checkAuthors(fresh)
        const deliverable = fresh.filter(m => this.who.wouldDeliver(m, channel))
        const keep = new Set(deliverable.slice(-MISSED_DELIVERIES).map(m => m.id))
        for (const msg of fresh) {
          await this.onMessage(msg, { missed: true, contextOnly: !keep.has(msg.id) })
          missed++
        }
      } catch (e) {
        this.log(`catch-up of ${channel.id} failed: ${e}`)
      }
    }
    this.log(`caught up: ${channels.length} channels, ${missed} missed messages`)
  }

  async stop(): Promise<void> {
    await this.transport.stop()
  }

  private record(msg: Msg, state: MessageState, dueAt: number | null, missed: boolean, channel?: ChannelInfo | null): Row | null {
    if (this.store.has(msg.id)) return null
    const info = channel === undefined ? this.store.channel(msg.channelId) : channel
    const kind = this.who.kindOf(msg.authorId, msg.webhook, msg.channelId)
    this.store.insert(msg, kind, this.who.addressedOf(msg, info), state, dueAt, missed)
    this.store.sawMessage(msg.channelId, msg.id)
    return this.store.get(msg.id)
  }

  private async channelOf(id: string): Promise<ChannelInfo | null> {
    const known = this.store.channel(id)
    if (known && known.name) return known
    const info = await this.transport.channel(id)
    if (info) this.store.saveChannel(info)
    return info
  }

  // ---------------------------------------------------------------- hearing

  /**
   * Records a message and decides what to do with it. An edit or delete that arrives while this
   * is still under way waits for it, so it is applied to what was recorded rather than lost.
   */
  async onMessage(msg: Msg, options: { missed?: boolean; contextOnly?: boolean } = {}): Promise<void> {
    const before = this.inFlight.get(msg.id)
    if (before) await before
    const work = this.handleMessage(msg, options)
    this.inFlight.set(msg.id, work)
    try {
      await work
    } finally {
      if (this.inFlight.get(msg.id) === work) this.inFlight.delete(msg.id)
      // deleted while it was being recorded
      if (this.goneEarly.has(msg.id) && this.store.get(msg.id)) {
        this.goneEarly.delete(msg.id)
        this.onDelete(msg.channelId, msg.id)
      }
    }
  }

  private async handleMessage(msg: Msg, options: { missed?: boolean; contextOnly?: boolean }): Promise<void> {
    if (this.store.has(msg.id)) return
    const channel = await this.channelOf(msg.channelId)
    if (!msg.webhook) await this.who.checkRoles(msg.authorId, msg.authorIsBot)
    const kind = this.who.kindOf(msg.authorId, msg.webhook, msg.channelId)
    // a webhook is no one to name or count on the team: its id is not a user's. nor is the office
    // bot, when a program posts through it
    if (kind !== 'stranger' && kind !== 'self' && !msg.webhook && !this.who.programOf(msg.authorId, msg.channelId)) this.roster.set(msg.authorId, msg.authorName)
    const addressed = this.who.addressedOf(msg, channel)
    const now = this.now()
    const missed = options.missed ?? false

    if (msg.system) {
      this.record(msg, 'recorded', null, missed, channel)
      return
    }

    // an admin answering, in words, a permission prompt that is actually waiting
    const permission = PERMISSION_REPLY.exec(msg.content)
    if (permission && kind === 'admin' && this.pendingPermissions.has(permission[2]!.toLowerCase())) {
      const requestId = permission[2]!.toLowerCase()
      this.pendingPermissions.delete(requestId)
      this.record(msg, 'resolved', null, missed, channel)
      this.permissionAnswer(requestId, permission[1]!.toLowerCase().startsWith('y'))
      return
    }

    const first = this.who.starts(msg, channel, kind, addressed, now, { router: this.selector !== null, contextOnly: options.contextOnly })
    const state = first.state
    const { dueAt, routed } = first
    this.record(msg, state, dueAt, missed, channel)
    if ((kind === 'agent' || kind === 'cli') && !options.contextOnly) this.lookForLoop(msg, channel)
    if (routed) {
      if (msg.attachments.length > 0) this.atRouter.add(msg.id)
      void this.route(msg, channel, kind, addressed)
        .catch(e => this.log(`router: ${e}`))
        .finally(() => this.atRouter.delete(msg.id))
    }
    if (kind === 'self' && !this.outbox.sentHere(msg.id)) {
      // this agent spoke here by some other route than the reply tool: that is still an answer
      const target = msg.replyToId ? this.store.get(msg.replyToId) : null
      const settled = msg.replyToId
        ? target?.state === 'delivered' ? [target] : []
        : this.store.open(msg.channelId).filter(r => r.createdAt <= msg.createdAt)
      for (const row of settled) await this.outbox.settle(row, 'replied')
    }
    if (state === 'queued' && dueAt !== null && dueAt <= now) await this.tick()
  }

  /** With agents talking among themselves for long enough, has the manager look whether it is a loop. */
  private lookForLoop(msg: Msg, channel: ChannelInfo | null): void {
    const { loopCheckEvery: every, loopWarnings: warnings, agentRunGapMs } = this.config.timing
    if (!this.loops || !(every > 0)) return
    const run = this.store.agentRun(msg.channelId, msg.createdAt, agentRunGapMs)
    if (run.count < every) return
    this.loops({
      chat: msg.channelId, where: place(channel), message: msg.id, at: msg.createdAt, run: run.count, since: run.since, every, warnings,
      messages: this.store
        .recent(msg.channelId, Math.min(run.count, LOOP_SHOWN))
        .filter(r => r.createdAt >= run.since && r.kind !== 'stranger' && r.deleted === 0 && r.outcome !== 'failed')
        .map(r => ({ id: r.id, line: this.asRead(r) })),
    })
  }

  /** The manager's word on a loop in a chat: an agent in it is told, and one that goes on holds them all. */
  loopSeen(v: LoopVerdict): void {
    if (!this.store.channel(v.chat)) return
    if (v.verdict === 'held') this.who.holdLoop(v.chat, v.at)
    if (!this.store.recent(v.chat, LOOP_SHOWN).some(r => r.kind === 'self' && r.createdAt >= v.since)) return
    this.emit({ content: neutral(loopNotice(v)), meta: { kind: 'loop', chat_id: v.chat, where: attr(v.where, 120) } })
    this.watch.active()
  }

  /** A line of a chat as the router's model reads it: this agent by its name. */
  private asRead(row: Row): string {
    return contextLine(row, this.selfId, this.channelName).replace(/^(\d\d:\d\d) You/, `$1 ${this.transport.me().name} (agent)`)
  }

  /**
   * Asks the router who a message is for. If this agent is picked, the message is handed over
   * at once; if not, it becomes context. If no decision comes, it stays queued for its turn.
   */
  private async route(msg: Msg, channel: ChannelInfo | null, kind: SenderKind, addressed: Addressed): Promise<void> {
    const recent = this.store
      .recent(msg.channelId, 12)
      // nor what a failed turn had in front of it: the router's model may refuse it as well
      .filter(r => r.id !== msg.id && r.kind !== 'stranger' && r.deleted === 0 && r.outcome !== 'failed' && r.createdAt > this.handover.failedAt())
      .map(r => this.asRead(r))
    const session = this.watch.session(this.now())
    const work = this.store.recentWork(5).map(r => {
      const what = r.kind === 'self' ? 'said' : `was asked by ${r.authorName}`
      return `${clock(r.createdAt)} ${what} in ${place(this.store.channel(r.channelId))}: ${excerpt(bodyText(r, this.channelName), 160)}`
    })
    const holders = addressed === 'someone_else' || addressed === 'you' ? this.who.holdersOf(msg) : []
    const answer = await this.selector!({
      message: {
        id: msg.id,
        where: place(channel),
        sender: msg.authorName,
        senderRole: roleWord(kind),
        addressed,
        ...(holders.length > 0 ? { holders } : {}),
        ...(kind === 'agent' || kind === 'cli' ? { agentRun: this.store.agentRun(msg.channelId, msg.createdAt, this.config.timing.agentRunGapMs).count } : {}),
        text: excerpt(textOf(msg), 4000),
        ...(msg.attachments.length > 0 ? { attachments: msg.attachments.map(a => ({ name: a.name, type: a.type, size: a.size, url: a.url })) } : {}),
      },
      recent,
      agent: { id: this.selfId, state: session.state === 'working' ? 'working' : 'idle', open: this.openForPeople().length, work },
    })
    if (!answer) return
    // decided: what is handed over from here on no longer waits for it
    this.atRouter.delete(msg.id)
    const { wake: picked, reading, attachments: previews, loop } = answer
    const row = this.store.get(msg.id)
    if (!row) return
    // what the router said is kept with the message (store.ts, Note), only for one this agent is
    // about to be handed
    const handOver = async (note: Note = {}) => {
      this.annotate(msg.id, { ...note, ...(loop ? { loop } : {}) })
      this.store.setState(msg.id, 'queued', this.now())
      await this.tick()
    }
    const read: Note = reading ? { reading } : {}
    // it names agents, which have it: the one it names gets it now that the router has answered
    if (holders.length > 0 && row.addressed === 'you') {
      if (row.state === 'queued') await handOver(read)
      return
    }
    // a fellow agent's message that names no one: handed over only if the router picks this agent
    if (kind === 'agent' && row.addressed === 'nobody') {
      if (picked.includes(this.selfId) && row.state === 'context' && row.deliveredAt === null && !row.deleted) await handOver({ picked: true, ...read })
      return
    }
    // it names another agent, which has it: this one reads it too only if the router says so,
    // and as a message of its own even if it was shown meanwhile as context
    if (holders.length > 0) {
      if (!picked.includes(this.selfId) || row.addressed !== 'someone_else' || row.deliveredAt !== null || row.deleted) return
      const names = holders.map(id => msg.mentions.find(m => m.id === id)?.name ?? (msg.replyToAuthorId === id ? msg.replyToAuthorName : undefined) ?? this.roster.get(id) ?? id)
      await handOver({ also: names.join(', '), ...read, ...(previews ? { previews } : {}) })
      return
    }
    // shown in the "since" block of another delivery while the router was asked: if the router
    // picked this agent, it is still this agent's to answer, so it goes out as a message of its own
    // (found by the fuzzer: the pick was dropped, the router counted the agent as holding it, and
    // when the others passed, nobody told the sender)
    const shownOnly = row.state === 'context' && row.shown === 1 && row.deliveredAt === null
    if (shownOnly && picked.includes(this.selfId) && row.addressed !== 'someone_else') {
      await handOver({ given: true, ...(previews ? { previews } : {}) })
      return
    }
    if (row.state !== 'queued') return
    // edited while the router was asked: what it says now decides when it names someone
    if (row.addressed === 'you') {
      await handOver()
      return
    }
    if (row.addressed === 'someone_else') {
      this.store.setState(msg.id, 'context')
      return
    }
    if (picked.includes(this.selfId)) {
      await handOver({ ...(kind !== 'agent' ? { given: true } : { picked: true }), ...read, ...(previews ? { previews } : {}) })
    } else {
      this.store.setState(msg.id, 'context')
    }
  }

  async onEdit(msg: Msg): Promise<void> {
    const pending = this.inFlight.get(msg.id)
    if (pending) await pending.catch(() => {})
    const row = this.store.get(msg.id)
    if (!row) {
      // an edit to something never recorded: new only if it is newer than what this chat has
      // been read up to, otherwise an old message that should not be handed over now
      const last = this.store.lastSeen(msg.channelId)
      if (last && !idAfter(msg.id, last)) {
        this.record(msg, 'recorded', null, false)
        return
      }
      return this.onMessage(msg)
    }
    const text = textOf(msg)
    if (text === row.content) return
    const channel = await this.channelOf(msg.channelId)
    const addressed = this.who.addressedOf(msg, channel)
    this.store.updateContent(msg.id, text, msg.editedAt ?? this.now(), addressed)
    if (row.kind === 'self' || row.kind === 'stranger') return
    if (row.state === 'queued') return // not handed over yet: it will go out with the new text
    if (row.state === 'context' || row.state === 'recorded') {
      // an edit can turn a message into one for this agent
      if (addressed === 'you' && row.addressed !== 'you') {
        this.store.setState(msg.id, 'queued', this.now())
        await this.tick()
      }
      return
    }
    // already handed over: tell the agent what it says now. A turn still working on it reads this
    // at its next step (the desk hands it over with priority "next"); it is not stopped, since that
    // would also stop its background agents and the tool call running. That step may have been the
    // answer, so the edit says so
    const fresh = this.store.get(msg.id)!
    const working = isPerson(fresh.kind) && fresh.state === 'delivered' && this.watch.session(this.now()).state === 'working'
    const head = working ? 'Edited while you were on it, so you may already have answered the first version' : 'Edited'
    this.emit({
      content: `[${head}. It now reads:]\n${bodyText(fresh, this.channelName)}`,
      meta: { ...this.handover.metaOf(fresh, channel), edited: 'true', kind: 'edit' },
    })
    this.watch.active()
  }

  onDelete(_channelId: string, messageId: string): void {
    const row = this.store.get(messageId)
    if (!row) {
      // deleted while it was being recorded: settled once it is
      if (this.inFlight.has(messageId)) this.goneEarly.add(messageId)
      return
    }
    this.store.markDeleted(messageId)
    if (row.state === 'delivered' || row.state === 'queued') this.store.resolve(messageId, 'deleted', this.now())
  }

  /** A person reacting to one of this agent's messages is told to the agent; nothing else is. */
  async onReaction(reaction: Reaction): Promise<void> {
    await this.who.checkRoles(reaction.userId, reaction.userIsBot)
    const kind = this.who.kindOf(reaction.userId)
    if (!isPerson(kind)) return
    const row = this.store.get(reaction.messageId)
    if (!row || row.kind !== 'self') return
    const channel = await this.channelOf(reaction.channelId)
    this.emit({
      content: `${reaction.userName} reacted ${reaction.emoji} to your message: "${excerpt(row.content, 200)}"`,
      meta: {
        chat_id: reaction.channelId,
        message_id: reaction.messageId,
        kind: 'reaction',
        sender: attr(reaction.userName, 60),
        sender_role: roleWord(kind),
        user_id: reaction.userId,
        where: attr(place(channel), 120),
      },
    })
    this.watch.active()
  }

  /** A message another agent passed to this one: it is handed over as if the router had picked this agent. */
  async onHandover(messageId: string, from: string, reason: string): Promise<void> {
    const row = this.store.get(messageId)
    if (!row || row.state === 'delivered' || row.state === 'resolved') return
    this.annotate(row.id, { given: true, passedBy: from, passReason: reason })
    this.store.setState(row.id, 'queued', this.now())
    await this.tick()
  }

  // ---------------------------------------------------------------- handing over

  /**
   * Hands every message whose time has come to the session, reminds the agent of messages from
   * people left without an outcome, and keeps the presence current. Called on a timer and
   * whenever something is due at once.
   */
  tick(): Promise<void> {
    // one at a time: two ticks at once could hand the same message over twice
    this.ticking = this.ticking.then(() => this.tickOnce()).catch(e => this.log(`tick failed: ${e}`))
    return this.ticking
  }

  private async tickOnce(): Promise<void> {
    const now = this.now()
    if (now - Number(this.store.getFact('alive_at') ?? 0) > 5000) this.store.setFact('alive_at', String(now))
    // held: the router still says whom a message is for, but nothing is handed over
    const why = this.watch.holding(now)
    if (why !== this.heldFor) {
      this.log(why ? `parked: ${why}` : 'no longer parked')
      // back: the presence follows the session again at once
      if (!why) this.handover.resetPresence()
      this.heldFor = why
    }
    if (why) return this.handover.parkedTick(now, why)
    await this.actions.passSilent(now)
    await this.handover.round(now)
  }

  /**
   * Said once by a session that was started afresh in place of one that could not go on, in the
   * chat where the old one stopped: people there should know it no longer remembers the talk.
   */
  announceFreshStart(marker: string): Promise<void> {
    return this.handover.announceFreshStart(marker)
  }

  // ---------------------------------------------------------------- the session

  /** Whether nothing is handed to the session just now (SessionWatch.holding says why). */
  isParked(): boolean {
    return this.watch.holding() !== null
  }

  /** Passes a permission prompt on to the admins, who alone may answer it. */
  async askPermission(request: PermissionRequest): Promise<void> {
    this.pendingPermissions.set(request.requestId.toLowerCase(), request.toolName)
    await this.transport.askPermission(this.config.admins, request)
  }

  /** An admin's answer to what the agent asked them outside a chat (a prompt, a card): a message of its own. */
  adminAnswered(kind: string, by: { id: string; name: string }, decision: string, text: string): void {
    this.emit({
      content: neutral(text),
      meta: { kind, sender: attr(by.name, 60), sender_role: 'admin', user_id: by.id, decision },
    })
    this.watch.active()
  }

  /** The session has read this message (Actions.markRead). */
  markRead(messageId: string): void {
    this.actions.markRead(messageId)
  }

  /** What the Stop hook asks: messages from people still open, as a reason not to stop yet. */
  openForPeople(): Row[] {
    return this.handover.openForPeople()
  }

  // ---------------------------------------------------------------- what the agent can do (actions.ts)

  attachmentsOf(chatId: string, messageId: string): Promise<Msg['attachments']> {
    return this.actions.attachmentsOf(chatId, messageId)
  }

  reply(chatId: string, text: string, replyTo?: string, files: string[] = []): Promise<string> {
    return this.actions.reply(chatId, text, replyTo, files)
  }

  pass(chatId: string, messageId: string, reason: string, suggest?: string): Promise<string> {
    return this.actions.pass(chatId, messageId, reason, suggest)
  }

  mark(chatId: string, outcome: 'done' | 'no_reply_needed', messageId?: string): Promise<string> {
    return this.actions.mark(chatId, outcome, messageId)
  }

  react(chatId: string, messageId: string, emoji: string): Promise<string> {
    return this.actions.react(chatId, messageId, emoji)
  }

  editMessage(chatId: string, messageId: string, text: string): Promise<string> {
    return this.actions.editMessage(chatId, messageId, text)
  }

  fetchMessages(chatId: string, query: { limit?: number; before?: string; after?: string; around?: string }): Promise<string> {
    return this.actions.fetchMessages(chatId, query)
  }

  searchMessages(text: string, chatId?: string, limit?: number): string {
    return this.actions.searchMessages(text, chatId, limit)
  }

  status(): Promise<string> {
    return this.actions.status()
  }

  createThread(chatId: string, name: string, messageId?: string): Promise<string> {
    return this.actions.createThread(chatId, name, messageId)
  }

  createForumPost(chatId: string, title: string, text: string, tags: string[] = []): Promise<string> {
    return this.actions.createForumPost(chatId, title, text, tags)
  }

  paperCut(cut: PaperCut): Promise<string> {
    return this.actions.paperCut(cut)
  }

  openDm(userId: string): Promise<string> {
    return this.actions.openDm(userId)
  }

  download(chatId: string, messageId: string): Promise<string> {
    return this.actions.download(chatId, messageId)
  }
}
