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
 */

import { realpathSync } from 'fs'
import { homedir } from 'os'
import { join, sep } from 'path'
import type { Config } from './config.ts'
import type { Probe } from './probe.ts'
import type { SelectRequest } from './router.ts'
import { attr, bodyText, clock, contextLine, deliveryText, excerpt, MESSAGE_LIMIT, neutral, place, roleWord } from './format.ts'
import { compose } from './tables.ts'
import { idAfter, textOf, type Row, type Store } from './store.ts'
import type {
  Addressed, ChannelInfo, MessageState, Msg, Notification, Outcome, PermissionRequest, Presence,
  Reaction, SenderKind, SendOptions, Transport,
} from './types.ts'

/** "yes abcde" / "no abcde": an answer to a permission prompt, as Claude Code's relay defines it. */
export const PERMISSION_REPLY = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

/** What every line the harness posts on an agent's behalf starts with. */
export const AUTOMATIC = /^\(automatic\)/

/** How long a conversation between two parties is taken to continue without naming anyone. */
const CONTINUITY_MS = 10 * 60_000
/** Most missed messages per channel delivered on their own after downtime; older ones become context. */
const MISSED_DELIVERIES = 10
/** How often the presence shown in the member list may change. */
const PRESENCE_EVERY_MS = 20_000
/** A reminder is repeated this many times at most, each after twice the wait of the one before. */
const MAX_NUDGES = 3
/** A session reported as working for longer than this without any sign of life is taken to have ended without saying so. */
const STALE_WORK_MS = 2 * 60 * 60_000
/** How long a message waits for the router's decision before agents fall back to taking turns. */
const ROUTER_WAIT_MS = 15_000
/** How long a check that someone holds a member role holds before it is asked again. */
const ROLE_CHECK_MS = 60_000
/**
 * How long a check that they don't holds: short, so someone given the role a moment after
 * speaking is heard the next time, while a stranger posting fast is not asked about every time.
 */
const NO_ROLE_CHECK_MS = 5_000
/** With plain history, how far back already-seen messages are shown with a delivery. */
const HISTORY_WINDOW_MS = 15 * 60_000
/** With no hook reporting, how long after a delivery or tool call the agent is taken to be working. */
const ASSUMED_WORK_MS = 90_000

/**
 * `failed`: the last turn ended in an error, so the agent stopped without finishing what it was doing.
 * `waiting`: Claude Code is stopped at its terminal, waiting for an answer there.
 */
/** A paper cut, as an agent logs it (the paper_cut tool). */
export type PaperCut = {
  title: string
  what: string
  howOften: string
  cost: string
  fix?: string
  tags?: string[]
  /** The open cut this is the same as: a +1 there instead of a new post. */
  sameAs?: string
  /** The agent saw the open cuts, and this is none of them. */
  isNew?: boolean
}

/** Tags that close a paper cut, besides the admin closing its post. */
const CLOSED_CUT_TAGS = ["won't fix", 'wont fix', 'fixed']

export type Session = { state: 'working' | 'idle' | 'failed' | 'waiting'; at: number; hook: boolean; error?: string; waitingFor?: string }

/** Asks the shared router which agents a message is for. Null when it cannot be reached. */
export type Selector = (request: SelectRequest) => Promise<string[] | { wake: string[]; reading?: string; loop?: string; attachments?: string } | null>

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
  /** Passes a message on through the router; with features.pass. */
  passer?: Passer
  /** Stops the turn the session is taking (Escape to Claude Code); with features.interrupt. */
  interrupter?: () => Promise<void>
  /** Asks Claude Code what state the session is in (see probe.ts). Without it, state is worked out from hooks and silence. */
  probe?: () => Promise<Probe | null>
  /** Tells the manager, if there is one, what has happened to this session. */
  report?: (event: 'failed' | 'waiting' | 'started', error?: string) => void
  /** Previews of a message's files, for one the router did not read (it names this agent, a DM). */
  previewer?: (attachments: { id?: string; name: string; type: string; size: number; url?: string }[]) => Promise<string | null>
  now?: () => number
  log?: (line: string) => void
}

/** A simple stable hash, so every agent computes the same answering order for a message. */
function hash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export class Switchboard {
  private config: Config
  private store: Store
  private transport: Transport
  private emit: (notification: Notification) => void
  private permissionAnswer: (requestId: string, allow: boolean) => void
  private now: () => number
  private log: (line: string) => void
  /** Who holds a member role (config.memberRoles), as last checked: user id → whether, and when. */
  private roleChecks = new Map<string, { member: boolean; at: number }>()
  private roleLookups = new Map<string, Promise<void>>()
  private selector: Selector | null
  private passer: Passer | null
  private interrupter: (() => Promise<void>) | null
  private previewer: CoreOptions['previewer'] | null
  /** When the turn was last interrupted, so that a burst of follow-ups interrupts it once. */
  private interruptedAt = 0
  /** Person's messages waiting for the burst to end before the router is asked, by when to ask. */
  private toRoute = new Map<string, number>()
  /** The earlier pieces of a message sent in pieces, by the id of the last piece. */
  private pieces = new Map<string, string[]>()
  /** The pieces of a message handed over in pieces, each id mapped to all of them: they are settled together. */
  private together = new Map<string, string[]>()
  /** Messages deleted while being recorded. */
  private goneEarly = new Set<string>()
  /** When start() began. */
  private startedAt = 0
  /** Since when the agent is parked for a deploy: its session has ended, and messages wait. */
  private parkedAt: number | null = null
  private parkedWhy = ''
  private limitParked = false
  /** Messages being recorded right now. */
  private inFlight = new Map<string, Promise<void>>()
  /** Last pieces that stand for a piece said to this agent. */
  private toMe = new Set<string>()
  /** Messages the router gave this agent, or another agent passed to it, which it may pass on. */
  private given = new Set<string>()
  /** Messages the router picked this agent for, whoever sent them. */
  private picked = new Set<string>()
  /** Messages that name another agent, which the router woke this agent for as well: whom they name. */
  private alsoWoken = new Map<string, string>()
  /** What the router said to the agents about a loop it saw, for the messages it said it on. */
  private loops = new Map<string, string>()
  /** How the router read a message that leans on what came before it, for the agents it woke. */
  private readings = new Map<string, string>()
  /** The files on messages the router gave this agent, as the router was shown them. */
  private previews = new Map<string, string>()
  /** Who passed a message to this agent, and why. */
  private handedOver = new Map<string, { from: string; reason: string }>()
  private probe: (() => Promise<Probe | null>) | null
  /** What Claude Code last said about the session, when, and since when it has been waiting. */
  private probed: { value: Probe; at: number; waitingSince: number } | null = null
  private probing = false
  private report: ((event: 'failed' | 'waiting' | 'started', error?: string) => void) | null
  private presence: { value: string; at: number } = { value: '', at: 0 }
  private lastActivity = 0
  /** When the agent last called one of this harness's tools: a sign of life, unlike being handed something. */
  private lastToolAt = 0
  /** While catching up, live messages wait here so they cannot move a chat's read position past what was missed. */
  /** What arrived live during a catch-up, in order: messages, edits and deletes. */
  private held: Array<{ msg: Msg; edit?: true } | { deleted: [string, string] }> | null = null
  private ticking: Promise<void> = Promise.resolve()
  private sending = 0
  private sentIds = new Set<string>()
  /** Permission prompts still waiting, by request id, with the tool each is for. */
  private pendingPermissions = new Map<string, string>()
  /** The names of the people and agents this agent knows, by id. */
  private roster = new Map<string, string>()
  /** Messages the agent was shown when it went to send, so it is not stopped for the same ones twice. */
  private warned = new Set<string>()
  /** Messages the session is known to have read (a hosted session reports each one as it starts). */
  private readIds = new Set<string>()
  /** How many digests in a row the agent has done nothing with, and when the agent last acted before the latest. */
  private digests = { ignored: 0, actedAt: 0 }

  constructor(options: CoreOptions) {
    this.config = options.config
    this.store = options.store
    this.transport = options.transport
    this.emit = options.emit
    this.permissionAnswer = options.permissionAnswer ?? (() => {})
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
    this.selector = options.selector ?? null
    this.passer = options.passer ?? null
    this.interrupter = options.interrupter ?? null
    this.previewer = options.previewer ?? null
    this.probe = options.probe ?? null
    this.report = options.report ?? null
  }

  private get selfId(): string {
    return this.transport.me().id
  }

  // ---------------------------------------------------------------- starting up

  /** Connects, then reads everything said while this agent was not listening. */
  async start(): Promise<void> {
    this.startedAt = this.now()
    this.loadPieces()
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
          this.emit({
            content: `${name} ${allow ? 'allowed' : 'denied'} your request to use ${tool}, and wrote:\n${neutral(note.trim())}`,
            meta: { kind: 'permission_note', sender: attr(name, 60), sender_role: 'admin', user_id: userId, decision: allow ? 'allowed' : 'denied' },
          })
          this.active()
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
    this.presence = { value: '', at: 0 }
    try {
      await this.catchUp()
    } finally {
      await this.release()
    }
  }

  /** Whether a missed message would be handed to the session on its own, not just kept as context. */
  private wouldDeliver(msg: Msg, channel: ChannelInfo | null): boolean {
    if (msg.system) return false
    const kind = this.kindOf(msg.authorId, msg.authorIsBot, msg.webhook)
    const addressed = this.addressedOf(msg, channel)
    if (kind === 'admin' || kind === 'member') return addressed !== 'someone_else'
    return kind === 'agent' && addressed === 'you' && channel?.kind !== 'dm'
  }

  /**
   * For every channel listened in: fetch what came after the last message recorded, in order.
   * A channel never seen before gets its recent history recorded without being delivered, so
   * the first start does not replay old conversations at the agent.
   */
  async catchUp(): Promise<{ channels: number; missed: number }> {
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
          await this.checkAuthors(recent)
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
        await this.checkAuthors(fresh)
        const deliverable = fresh.filter(m => this.wouldDeliver(m, channel))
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
    return { channels: channels.length, missed }
  }

  async stop(): Promise<void> {
    await this.transport.stop()
  }

  // ---------------------------------------------------------------- classifying

  kindOf(authorId: string, isBot: boolean, webhook = false): SenderKind {
    if (authorId === this.selfId) return 'self'
    if (this.config.agents.includes(authorId)) return 'agent'
    // someone named in the configuration is who the configuration says, bot or not: a bridge
    // or a test driver can be a member. any other bot is a stranger
    if (this.config.admins.includes(authorId)) return 'admin'
    if (this.isMember(authorId)) return 'member'
    // a webhook in a channel listened in was made there by someone who runs the server: what it
    // posts counts as a member's message (Thomas: "a message is a message"), and can wake an agent
    if (webhook) return 'member'
    void isBot
    return 'stranger'
  }

  /** A person on the team who is not an admin: named in the configuration, or holding a member role when last checked. */
  private isMember(userId: string): boolean {
    return this.config.members.includes(userId) || this.roleChecks.get(userId)?.member === true
  }

  /**
   * Asks the platform whether this person holds one of the member roles, unless that was asked
   * lately (a minute for yes, five seconds for no), so kindOf knows. Bots and webhooks never count by role, nor does anyone
   * the configuration already names. When the platform cannot be asked, the person is not a
   * member: what they say then is recorded as a stranger's and never delivered.
   */
  private async checkRoles(userId: string, bot: boolean): Promise<void> {
    const roles = this.config.memberRoles
    if (roles.length === 0 || bot || userId === this.selfId) return
    if (this.config.agents.includes(userId) || this.config.admins.includes(userId) || this.config.members.includes(userId)) return
    const known = this.roleChecks.get(userId)
    if (known && this.now() - known.at < (known.member ? ROLE_CHECK_MS : NO_ROLE_CHECK_MS)) return
    const pending = this.roleLookups.get(userId)
    if (pending) return pending
    const lookup = (async () => {
      try {
        let member = false
        for (const server of new Set(roles.map(r => r.server))) {
          const held = await this.transport.rolesOf(server, userId)
          if (held && roles.some(r => r.server === server && held.includes(r.role))) {
            member = true
            break
          }
        }
        this.roleChecks.set(userId, { member, at: this.now() })
      } catch (e) {
        this.roleChecks.delete(userId)
        this.log(`could not check the roles of ${userId}: ${e}`)
      } finally {
        this.roleLookups.delete(userId)
      }
    })()
    this.roleLookups.set(userId, lookup)
    return lookup
  }

  /** checkRoles for everyone who wrote these messages or is replied to in them. */
  private async checkAuthors(messages: Msg[]): Promise<void> {
    const people = new Map<string, boolean>()
    for (const m of messages) {
      if (!m.webhook) people.set(m.authorId, m.authorIsBot)
      if (m.replyToAuthorId && !people.has(m.replyToAuthorId)) people.set(m.replyToAuthorId, false)
    }
    for (const [id, bot] of people) await this.checkRoles(id, bot)
  }

  addressedOf(msg: Msg, channel: ChannelInfo | null): Addressed {
    if (channel?.kind === 'dm') return 'you'
    if (msg.mentions.some(m => m.id === this.selfId)) return 'you'
    let repliedTo = msg.replyToAuthorId
    if (!repliedTo && msg.replyToId) repliedTo = this.store.get(msg.replyToId)?.authorId
    if (repliedTo === this.selfId) return 'you'
    if (msg.mentionEveryone) return 'everyone'
    if (msg.mentionRoleIds.length > 0 && channel?.serverId) {
      const mine = this.transport.me().roleIds(channel.serverId)
      if (msg.mentionRoleIds.some(id => mine.includes(id))) return 'everyone'
      return 'someone_else'
    }
    if (msg.mentions.some(m => m.id !== msg.authorId)) return 'someone_else'
    if (repliedTo && repliedTo !== msg.authorId) return 'someone_else'
    return 'nobody'
  }

  /** The agents, this one among them, a message names or replies to: they have it already. */
  holdersOf(msg: Msg): string[] {
    const agents = new Set([...this.config.agents, this.selfId])
    const ids = msg.mentions.filter(m => agents.has(m.id) && m.id !== msg.authorId).map(m => m.id)
    const repliedTo = msg.replyToAuthorId ?? (msg.replyToId ? this.store.get(msg.replyToId)?.authorId : undefined)
    if (repliedTo && agents.has(repliedTo) && repliedTo !== msg.authorId) ids.push(repliedTo)
    return [...new Set(ids)]
  }

  /**
   * When a message names nobody, who it most likely continues talking to: the agents the same
   * person addressed just before, or the agent that spoke last. Empty when there is no telling.
   */
  likelyFor(msg: Msg): string[] {
    const recent = this.store.recent(msg.channelId, 12).filter(r => r.kind !== 'stranger' && r.id !== msg.id && r.createdAt <= msg.createdAt && idAfter(msg.id, r.id))
    const last = recent[recent.length - 1]
    if (!last || msg.createdAt - last.createdAt > CONTINUITY_MS) return []
    const agents = [this.selfId, ...this.config.agents]
    if (last.authorId === msg.authorId) {
      const named = (JSON.parse(last.mentions) as { id: string }[]).map(m => m.id).filter(id => agents.includes(id))
      if (named.length > 0) return named
      if (last.replyToId) {
        const target = this.store.get(last.replyToId)
        if (target && agents.includes(target.authorId)) return [target.authorId]
      }
      return []
    }
    if (!agents.includes(last.authorId)) return []
    // an agent spoke last. that makes it the likely party only if it was talking to this
    // sender: it replied to them or named them, or they had just addressed it. merely having
    // spoken last does not, or one agent would end up answering everything in a busy room
    const toSender =
      (JSON.parse(last.mentions) as { id: string }[]).some(m => m.id === msg.authorId) ||
      (last.replyToId ? this.store.get(last.replyToId)?.authorId === msg.authorId : false)
    // between two agents, taking turns is itself the conversation
    if (toSender || this.config.agents.includes(msg.authorId) || msg.authorId === this.selfId) return [last.authorId]
    const mine = [...recent].reverse().find(r => r.authorId === msg.authorId)
    if (mine && msg.createdAt - mine.createdAt <= CONTINUITY_MS) {
      const named = (JSON.parse(mine.mentions) as { id: string }[]).map(m => m.id)
      if (named.includes(last.authorId)) return [last.authorId]
    }
    return []
  }

  /** This agent's place in the order agents answer a message nobody in particular was asked. */
  rank(msg: Msg): number {
    const likely = this.likelyFor(msg)
    const others = [this.selfId, ...this.config.agents.filter(id => id !== this.selfId)]
    const order = others
      .map(id => ({ id, key: (likely.includes(id) ? 0 : 1) * 2 ** 33 + hash(msg.id + ':' + id) }))
      .sort((a, b) => a.key - b.key)
    return order.findIndex(o => o.id === this.selfId)
  }

  private record(msg: Msg, state: MessageState, dueAt: number | null, missed: boolean, channel?: ChannelInfo | null): Row | null {
    if (this.store.has(msg.id)) return null
    const info = channel === undefined ? this.store.channel(msg.channelId) : channel
    const kind = this.kindOf(msg.authorId, msg.authorIsBot, msg.webhook)
    this.store.insert(msg, kind, this.addressedOf(msg, info), state, dueAt, missed)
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
    if (!msg.webhook) await this.checkRoles(msg.authorId, msg.authorIsBot)
    const kind = this.kindOf(msg.authorId, msg.authorIsBot, msg.webhook)
    // a webhook is no one to name or count on the team: its id is not a user's
    if (kind !== 'stranger' && kind !== 'self' && !msg.webhook) this.roster.set(msg.authorId, msg.authorName)
    const addressed = this.addressedOf(msg, channel)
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

    let state: MessageState = 'recorded'
    let dueAt: number | null = null
    let routed = false
    if (kind === 'self' || kind === 'stranger') {
      state = 'recorded'
    } else if (channel?.kind === 'dm' && kind === 'agent') {
      state = 'recorded' // agents do not DM each other
    } else if (kind === 'agent' && AUTOMATIC.test(msg.content)) {
      // a fellow agent's harness speaking, not the agent. these lines are for people. handed to
      // other agents they start turns, and when those fail too every agent ends up announcing
      // its failure to the others in a loop
      state = 'context'
    } else if (kind === 'agent' && this.store.agentRun(msg.channelId) >= this.config.timing.maxAgentRun) {
      // the backstop: agents have talked among themselves this long with no person speaking.
      // nothing more from them wakes anyone, not even a mention, until a person speaks here
      state = 'context'
    } else if (kind === 'agent' && this.selector && !options.contextOnly) {
      // a fellow agent's message goes through the router, whoever it names: agents can wait the
      // moment it takes, and the router may have a word for them about a loop. one that names
      // this agent, or everyone, is handed over once the router has answered, or after the wait;
      // any other only if the router picks this agent
      if (addressed === 'you' || addressed === 'everyone') {
        state = 'queued'
        dueAt = now + ROUTER_WAIT_MS
      } else state = 'context'
      routed = true
    } else if (addressed === 'someone_else' || options.contextOnly) {
      state = addressed === 'you' ? 'queued' : 'context'
      if (state === 'queued') dueAt = now
      // a person's message for another agent reaches that agent at once; the router is asked
      // whether anyone else needs it as well. it stays context here unless the router says so
      if (addressed === 'someone_else' && !options.contextOnly && this.selector && kind !== 'agent' && this.holdersOf(msg).length > 0) routed = true
    } else if (addressed === 'you') {
      state = 'queued'
      dueAt = now
    } else {
      // everyone, or nobody in particular. From a person it always reaches the agent. From a
      // fellow agent it does only when it continues a conversation with this agent or calls on
      // everyone, and not once agents have talked among themselves for too long; otherwise it
      // waits as context for the next delivery, so one answer does not wake every agent
      const fromAgent = kind === 'agent'
      const forMe = addressed === 'everyone' || this.likelyFor(msg).includes(this.selfId)
      const longRun = fromAgent && this.store.agentRun(msg.channelId) >= this.config.timing.maxAgentRun
      if (fromAgent && (!forMe || longRun)) state = 'context'
      // in a team where the others are not on switchboard, nobody would take turns on it
      else if (!fromAgent && this.config.features.addressedOnly && addressed !== 'everyone') state = 'context'
      else {
        state = 'queued'
        // turns are taken on missed messages too: agents that come back together would otherwise all answer
        dueAt = now + this.rank(msg) * this.config.timing.staggerMs
        // with a router, a person's message waits for its decision instead; taking turns is
        // what happens if the decision does not come
        if (this.selector && !fromAgent) {
          dueAt += ROUTER_WAIT_MS
          routed = true
        }
      }
    }
    // a person's message sent in pieces is one message: the earlier pieces not yet handed over
    // become the start of the last one, and the wait begins again
    const burst = this.config.timing.burstMs
    let routeLater = false
    if (burst > 0 && !missed && state === 'queued' && (kind === 'admin' || kind === 'member')) {
      const earlier = this.store
        .recent(msg.channelId, 20)
        .filter(r => r.authorId === msg.authorId && r.state === 'queued' && r.id !== msg.id)
      if (earlier.length > 0) {
        const ids = earlier.flatMap(r => [...(this.pieces.get(r.id) ?? []), r.id])
        for (const r of earlier) {
          this.store.setState(r.id, 'context')
          this.toRoute.delete(r.id)
          this.pieces.delete(r.id)
        }
        this.pieces.set(msg.id, ids)
        // a piece said to this agent makes the whole of it said to this agent, however many pieces back
        const toMe = ids.some(id => this.store.get(id)?.addressed === 'you')
        if (toMe) this.toMe.add(msg.id)
        this.savePieces()
        if (toMe && routed) {
          routed = false
          dueAt = now
        }
      }
      if (dueAt !== null) dueAt += burst
      if (routed) {
        routeLater = true
        this.toRoute.set(msg.id, now + burst)
        this.savePieces()
      }
    }
    this.record(msg, state, dueAt, missed, channel)
    if (routed && !routeLater) void this.route(msg, channel, kind, addressed).catch(e => this.log(`router: ${e}`))
    if (kind === 'self' && this.sending === 0 && !this.sentIds.has(msg.id)) {
      // this agent spoke here by some other route than the reply tool: that is still an answer
      const target = msg.replyToId ? this.store.get(msg.replyToId) : null
      const settled = msg.replyToId
        ? target?.state === 'delivered' ? [target] : []
        : this.store.open(msg.channelId).filter(r => r.createdAt <= msg.createdAt)
      for (const row of settled) await this.settle(row, 'replied')
    }
    if (state === 'queued' && dueAt !== null && dueAt <= now) await this.tick()
  }

  /**
   * Asks the router who a message is for. If this agent is picked, the message is handed over
   * at once; if not, it becomes context. If no decision comes, it stays queued for its turn.
   */
  private async route(msg: Msg, channel: ChannelInfo | null, kind: SenderKind, addressed: Addressed): Promise<void> {
    const name = (id: string) => this.store.channel(id)?.name ?? null
    const recent = this.store
      .recent(msg.channelId, 12)
      .filter(r => r.id !== msg.id && r.kind !== 'stranger' && r.deleted === 0)
      .map(r => contextLine(r, this.selfId, name).replace(/^(\d\d:\d\d) You/, `$1 ${this.transport.me().name} (agent)`))
    const session = this.session(this.now())
    const work = this.store.recentWork(5).map(r => {
      const what = r.kind === 'self' ? 'said' : `was asked by ${r.authorName}`
      return `${clock(r.createdAt)} ${what} in ${place(this.store.channel(r.channelId))}: ${excerpt(bodyText(r, name), 160)}`
    })
    const holders = addressed === 'someone_else' || addressed === 'you' ? this.holdersOf(msg) : []
    const answer = await this.selector!({
      message: {
        id: msg.id,
        where: place(channel),
        sender: msg.authorName,
        senderRole: roleWord(kind),
        addressed,
        ...(holders.length > 0 ? { holders } : {}),
        ...(kind === 'agent' ? { agentRun: this.store.agentRun(msg.channelId) } : {}),
        text: excerpt(textOf(msg), 4000),
        ...(msg.attachments.length > 0 ? { attachments: msg.attachments.map(a => ({ name: a.name, type: a.type, size: a.size, url: a.url })) } : {}),
      },
      recent,
      agent: { id: this.selfId, state: session.state === 'working' ? 'working' : 'idle', open: this.openForPeople().length, work },
    })
    if (!answer) return
    const picked = Array.isArray(answer) ? answer : answer.wake
    const reading = Array.isArray(answer) ? undefined : answer.reading
    const previews = Array.isArray(answer) ? undefined : answer.attachments
    const loop = Array.isArray(answer) ? undefined : answer.loop
    const row = this.store.get(msg.id)
    if (!row) return
    // kept only for a message this agent is about to be handed
    const handOver = async () => {
      if (loop) this.loops.set(msg.id, loop)
      this.store.setState(msg.id, 'queued', this.now())
      await this.tick()
    }
    // it names agents, which have it: the one it names gets it now that the router has answered
    if (holders.length > 0 && row.addressed === 'you') {
      if (row.state === 'queued') {
        if (reading) this.readings.set(msg.id, reading)
        await handOver()
      }
      return
    }
    // a fellow agent's message that names no one: handed over only if the router picks this agent
    if (kind === 'agent' && row.addressed === 'nobody') {
      if (picked.includes(this.selfId) && row.state === 'context' && row.deliveredAt === null && !row.deleted) {
        this.picked.add(msg.id)
        if (reading) this.readings.set(msg.id, reading)
        await handOver()
      }
      return
    }
    // it names another agent, which has it: this one reads it too only if the router says so,
    // and as a message of its own even if it was shown meanwhile as context
    if (holders.length > 0) {
      if (!picked.includes(this.selfId) || row.addressed !== 'someone_else' || row.deliveredAt !== null || row.deleted) return
      const names = holders.map(id => msg.mentions.find(m => m.id === id)?.name ?? (msg.replyToAuthorId === id ? msg.replyToAuthorName : undefined) ?? this.roster.get(id) ?? id)
      this.alsoWoken.set(msg.id, names.join(', '))
      if (reading) this.readings.set(msg.id, reading)
      if (previews) this.previews.set(msg.id, previews)
      await handOver()
      return
    }
    // shown in the "since" block of another delivery while the router was asked: if the router
    // picked this agent, it is still this agent's to answer, so it goes out as a message of its own
    // (found by the fuzzer: the pick was dropped, the router counted the agent as holding it, and
    // when the others passed, nobody told the sender)
    const shownOnly = row.state === 'context' && row.shown === 1 && row.deliveredAt === null && ![...this.pieces.values()].some(ids => ids.includes(row.id))
    if (shownOnly && picked.includes(this.selfId) && row.addressed !== 'someone_else') {
      this.given.add(msg.id)
      await handOver()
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
      // what it carried was not said to that someone: it is decided on by itself
      this.releasePieces(msg.id, true, true)
      return
    }
    if (picked.includes(this.selfId)) {
      if (reading) this.readings.set(msg.id, reading)
      if (previews) this.previews.set(msg.id, previews)
      if (kind !== 'agent') this.given.add(msg.id)
      else this.picked.add(msg.id)
      await handOver()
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
    const addressed = this.addressedOf(msg, channel)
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
    // already handed over: tell the agent what it says now. If it is still working on it, the
    // turn is stopped first, so it does not finish an answer to what the message no longer says
    const fresh = this.store.get(msg.id)!
    let stopped = false
    if (
      this.config.features.interrupt && this.interrupter && (fresh.kind === 'admin' || fresh.kind === 'member') &&
      fresh.state === 'delivered' && this.session(this.now()).state === 'working'
    ) {
      stopped = await this.interruptTurn(fresh)
    }
    this.emit({
      content: `[Edited. It now reads:]\n${bodyText(fresh, id => this.store.channel(id)?.name ?? null)}`,
      meta: { ...this.metaOf(fresh, channel), edited: 'true', kind: 'edit', ...(stopped ? { interrupted: 'by switchboard, to hand you this edit' } : {}) },
    })
    this.active()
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
    // the last piece of a message sent in pieces is gone before it was handed over: the piece
    // before it takes its place, so the rest of what the person said is not lost with it
    this.releasePieces(messageId, row.state === 'queued', false)
  }

  /**
   * The message that carried earlier pieces will not be handed over (deleted, or edited to be for
   * someone else): the latest piece left takes its place, with the ones before it.
   */
  private releasePieces(messageId: string, wasQueued: boolean, askRouter: boolean): void {
    const pieces = this.pieces.get(messageId)
    this.pieces.delete(messageId)
    const wasToMe = this.toMe.delete(messageId)
    const routing = this.toRoute.delete(messageId)
    if (pieces) this.savePieces()
    if (!wasQueued || !pieces) return
    const live = pieces.filter(id => this.store.get(id)?.deleted === 0)
    const heir = live.pop()
    if (!heir) return
    if (live.length > 0) this.pieces.set(heir, live)
    if (wasToMe) this.toMe.add(heir)
    this.savePieces()
    const now = this.now()
    if ((routing || (askRouter && this.selector)) && !wasToMe && this.store.get(heir)?.addressed !== 'you') {
      this.store.setState(heir, 'queued', now + ROUTER_WAIT_MS)
      this.toRoute.set(heir, now)
    } else {
      this.store.setState(heir, 'queued', now)
    }
  }

  /** A person reacting to one of this agent's messages is told to the agent; nothing else is. */
  async onReaction(reaction: Reaction): Promise<void> {
    await this.checkRoles(reaction.userId, reaction.userIsBot)
    const kind = this.kindOf(reaction.userId, reaction.userIsBot)
    if (kind !== 'admin' && kind !== 'member') return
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
    this.active()
  }

  // ---------------------------------------------------------------- handing over

  private metaOf(row: Row, channel: ChannelInfo | null): Record<string, string> {
    const meta: Record<string, string> = {
      chat_id: row.channelId,
      message_id: row.id,
      sender: attr(row.authorName, 60),
      sender_role: roleWord(row.kind),
      user_id: row.authorId,
      addressed: row.addressed,
      where: attr(place(channel), 120),
      ts: new Date(row.createdAt).toISOString(),
    }
    if (channel?.serverName) meta.server = attr(channel.serverName, 60)
    if (channel?.tags && channel.kind === 'forum_post' && channel.tags.length > 0) meta.tags = attr(channel.tags.join(', '), 120)
    if (row.replyToId) {
      meta.reply_to_id = row.replyToId
      const target = this.store.get(row.replyToId)
      if (target && target.kind !== 'stranger') {
        meta.reply_to_sender = target.kind === 'self' ? 'you' : attr(target.authorName, 60)
        meta.reply_to_text = attr(target.content, 200)
      }
    }
    const mentions = (JSON.parse(row.mentions) as { id: string; name: string }[]).map(m => (m.id === this.selfId ? 'you' : m.name))
    if (mentions.length > 0) meta.mentions = attr(mentions.join(', '), 200)
    const attachments = JSON.parse(row.attachments) as { name: string; type: string; size: number }[]
    if (attachments.length > 0) {
      meta.attachment_count = String(attachments.length)
      meta.attachments = attr(attachments.map(a => `${a.name} (${a.type}, ${Math.ceil(a.size / 1024)}KB)`).join('; '), 400)
    }
    if (row.missed) meta.missed = 'true'
    if (row.editedAt) meta.edited = 'true'
    return meta
  }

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
    for (const [id, at] of this.toRoute) {
      if (at > now) continue
      this.toRoute.delete(id)
      this.savePieces()
      const row = this.store.get(id)
      if (!row || row.state !== 'queued') continue
      const channel = await this.channelOf(row.channelId)
      const msg = { id: row.id, channelId: row.channelId, authorId: row.authorId, authorName: row.authorName, content: row.content, createdAt: row.createdAt, mentions: [], attachments: JSON.parse(row.attachments) } as unknown as Msg
      void this.route(msg, channel, row.kind, row.addressed).catch(e => this.log(`router: ${e}`))
    }
    // out of usage (the session host says until when): messages wait as for a deploy, with no
    // reminders or reports of a stuck session, and the presence says when it is back
    const limitedUntil = Number(this.store.getFact('limited_until') ?? 0)
    if (limitedUntil > now && (this.parkedAt === null || this.limitParked)) {
      this.limitParked = true
      const at = new Date(limitedUntil).toISOString().slice(11, 16)
      await this.park(`Out of usage: back at ${at} UTC`)
    } else if (limitedUntil <= now && this.limitParked) {
      this.limitParked = false
      this.unpark()
    }
    // parked: the router still says whom a message is for, but nothing is handed over
    if (this.parkedAt !== null) return this.parkedTick(now)
    await this.passSilent(now)
    for (const row of this.store.due(now)) {
      // shown meanwhile as context of another delivery
      const current = this.store.get(row.id)
      if (!current || current.state !== 'queued') continue
      await this.deliver(current)
    }
    await this.refreshProbe(now)
    await this.reportFailure(now)
    await this.reportStuck(now)
    this.remind(now)
    this.digest(now)
    await this.showPresence(now)
  }

  private async deliver(row: Row): Promise<void> {
    const channel = await this.channelOf(row.channelId)
    const name = (id: string) => this.store.channel(id)?.name ?? null
    // what was said around it that the session has not seen. what fellow agents said since is
    // the reason a broadcast waits its turn
    const around = this.store.around(row, this.config.timing.contextLimit)
    let before = around.before
    const after = around.after
    if (this.config.features.plainHistory) {
      // the conversation the message belongs to, seen or not, so that a message that leans on
      // the one before it ("everyone", "and the other one?") can be read the way it was meant
      const unseen = new Set(before.map(r => r.id))
      const seen = this.store
        .recent(row.channelId, this.config.timing.contextLimit + 1)
        .filter(r => r.id !== row.id && !unseen.has(r.id) && r.kind !== 'stranger' && r.deleted === 0)
        .filter(r => r.createdAt <= row.createdAt && row.createdAt - r.createdAt < HISTORY_WINDOW_MS)
      before = [...seen, ...before].sort((a, b) => a.createdAt - b.createdAt).slice(-this.config.timing.contextLimit)
    }

    const meta = this.metaOf(row, channel)
    // who the conversation was with is a guess the router has already weighed when it picked this
    // agent; shown anyway, it overrode the router (found live: the agent holding the answer marked
    // the question not for it because likely_for named the agent the sender had just been talking to)
    if ((row.addressed === 'nobody' || row.addressed === 'everyone') && !this.given.has(row.id) && !this.picked.has(row.id)) {
      const likely = this.likelyForRow(row)
      if (likely) meta.likely_for = likely
    }
    this.picked.delete(row.id)
    const reading = this.readings.get(row.id)
    if (reading) {
      meta.router_reading = attr(reading, 300)
      this.readings.delete(row.id)
    }
    const loopNote = this.loops.get(row.id)
    if (loopNote) {
      meta.loop = attr(loopNote, 300)
      this.loops.delete(row.id)
    }
    const also = this.alsoWoken.get(row.id)
    if (also) {
      meta.also_for_you = attr(`the router woke you too; it is for ${also}, who has it`, 200)
      this.alsoWoken.delete(row.id)
    }
    // a message the router gave this agent may be passed on: say so, since the tool for it is easy to miss
    if (this.config.features.pass && this.passer && this.given.has(row.id)) meta.passable = 'yes'
    const handed = this.handedOver.get(row.id)
    if (handed) {
      meta.passed_by = attr(handed.from, 80)
      meta.pass_reason = attr(handed.reason, 300)
      this.handedOver.delete(row.id)
    }
    // a follow-up to a message the agent is still working on: stop that turn first, so the agent
    // starts again with both in front of it (Claude Code holds a channel message until the turn ends)
    const followUp =
      this.config.features.interrupt && this.interrupter && (row.kind === 'admin' || row.kind === 'member') &&
      this.session(this.now()).state === 'working' &&
      this.store.open(row.channelId).some(r => r.authorId === row.authorId && r.id !== row.id)
    // Claude Code marks the stopped turn "[Request interrupted by user]": say who it was, or an agent
    // can take it for a person telling it to stop and hold everything after (seen with Haiku)
    if (followUp && (await this.interruptTurn(row))) meta.interrupted = 'by switchboard, to hand you this follow-up'
    // the files, as the router was shown them; download_attachment has the files themselves
    const previews = this.previews.get(row.id)
    this.previews.delete(row.id)
    let files = previews ? `\n\n[What the router was shown of the files on ${row.authorName}'s message]\n${previews}` : ''
    // a message the router did not read gets the same previews of its files (every message, everywhere)
    if (!previews && this.previewer) {
      const attachments = JSON.parse(row.attachments) as Parameters<NonNullable<CoreOptions['previewer']>>[0]
      if (attachments.length > 0) {
        const made = await this.previewer(attachments).catch(() => null)
        if (made) files = `\n\n[A preview of the files on ${row.authorName}'s message; download_attachment has the files themselves]\n${made}`
      }
    }
    this.emit({ content: deliveryText(row, before, after, channel, this.selfId, name, this.config.features.plainHistory) + files, meta })
    const now = this.now()
    this.store.markDelivered(row.id, now)
    // the earlier pieces of it are handed over with it, and settled with it
    const parts = this.pieces.get(row.id) ?? []
    for (const id of parts) this.store.markDelivered(id, now)
    if (parts.length > 0) for (const id of [...parts, row.id]) this.together.set(id, [...parts, row.id])
    if (this.pieces.delete(row.id)) this.savePieces()
    this.store.setFact('last_delivery', JSON.stringify({ chatId: row.channelId, messageId: row.id, at: now }))
    for (const r of after) if (r.state === 'queued') this.store.setState(r.id, 'context')
    this.store.markShown([...before, ...after].map(r => r.id))
    this.active()

    // agents' chatter needs no outcome; anything from a person, and anything said to this agent, does
    const needsOutcome = row.kind === 'admin' || row.kind === 'member' || row.addressed === 'you'
    if (!needsOutcome) this.store.resolve(row.id, 'no_reply_needed', now)
    else if (row.kind !== 'agent') {
      if (this.parkedIds().includes(row.id)) await this.signal(row, this.config.reactions.parked, false)
      await this.signal(row, this.config.reactions.seen, true)
      void this.transport.typing(row.channelId).catch(() => {})
    }
  }

  private likelyForRow(row: Row): string | null {
    const msg = { id: row.id, channelId: row.channelId, authorId: row.authorId, createdAt: row.createdAt } as Msg
    const ids = this.likelyFor(msg)
    if (ids.length === 0) return null
    const names = ids.map(id => {
      if (id === this.selfId) return 'you'
      const known = this.store.recent(row.channelId, 40).find(r => r.authorId === id)
      return known?.authorName ?? 'another agent'
    })
    return attr(names.join(', '), 120)
  }

  private async signal(row: Row, emoji: string, on: boolean): Promise<void> {
    if (!emoji) return
    try {
      if (on) await this.transport.react(row.channelId, row.id, emoji)
      else await this.transport.unreact(row.channelId, row.id, emoji)
    } catch (e) {
      this.log(`reaction on ${row.id} failed: ${e}`)
    }
  }

  /**
   * A turn that ends in an error leaves the agent silent with nothing to show for it. The hook
   * records the failure; this makes it visible, once: a mark on the message the agent was on,
   * and a line in that chat, so whoever was waiting knows to stop waiting.
   */
  private async reportFailure(now: number): Promise<void> {
    const session = this.readSession()
    if (!session || session.state !== 'failed') return
    if (this.store.getFact('failure_reported') === String(session.at)) return
    this.store.setFact('failure_reported', String(session.at))
    // the manager decides whether this is cured by a new session, and gives it one
    this.report?.('failed', session.error)
    const raw = this.store.getFact('last_delivery')
    if (!raw) return
    const last = JSON.parse(raw) as { chatId: string; messageId: string; at: number }
    if (now - last.at > 6 * 60 * 60_000) return
    const row = this.store.get(last.messageId)
    // whatever the agent had in front of it in that turn is closed as failed. left open, it
    // would be reminded of the same message, and a message the model refuses fails every time
    const turnStart = this.store.getFact('failed_turn_start')
    for (const open of this.store.open()) {
      if (open.id === last.messageId || (turnStart && (open.deliveredAt ?? 0) >= Number(turnStart) - 2000)) {
        this.store.resolve(open.id, 'failed', now)
        await this.signal(open, this.config.reactions.seen, false)
      }
    }
    try {
      if (row && row.kind !== 'self') await this.transport.react(last.chatId, last.messageId, '⚠️')
      await this.send(last.chatId, {
        text: `(automatic) My last turn ended in an error before I finished${session.error ? `: ${excerpt(session.error, 200)}` : ''}. ${this.report ? 'I have stopped. If a new session will cure it, I will be given one shortly and will say so here.' : 'I have stopped and will not continue on my own. Send me a message to have me try again.'}`,
      })
    } catch (e) {
      this.log(`could not report a failed turn: ${e}`)
    }
  }

  /** Asks Claude Code for the session's state every few seconds; the answer is trusted while fresh. */
  private async refreshProbe(now: number): Promise<void> {
    if (!this.probe || this.probing || (this.probed && now - this.probed.at < 8000)) return
    this.probing = true
    try {
      const value = await this.probe()
      if (value) {
        const was = this.probed?.value.status === 'waiting' ? this.probed.waitingSince : 0
        this.probed = { value, at: now, waitingSince: value.status === 'waiting' ? was || now : 0 }
      }
    } finally {
      this.probing = false
    }
  }

  private freshProbe(now: number): Probe | null {
    return this.probed && now - this.probed.at < 45_000 ? this.probed.value : null
  }

  /** The last sign that the session is doing anything: a hook, a tool call, or something handed to it. */
  private lastSign(): number {
    const known = this.readSession()
    return Math.max(known?.at ?? 0, this.lastToolAt, Number(this.store.getFact('alive') ?? 0))
  }

  /** How long a session that should be working has shown no activity, or 0 when that is not the case. */
  quietFor(now: number): number {
    const wait = this.config.timing.quietMs
    // Claude Code's own word on the session is better than inferring from silence
    if (this.freshProbe(now)) return 0
    if (wait <= 0 || this.store.getFact('hook_seen') === null) return 0
    const known = this.readSession()
    if (known?.state !== 'working') return 0
    const quiet = now - this.lastSign()
    return quiet >= wait ? quiet : 0
  }

  /**
   * Tells people when the agent may be stuck, in the two ways that no end-of-turn hook reports:
   * Claude Code waiting at its terminal for an answer nobody is there to give, and a session that
   * was handed something and has shown no activity since. Each is said once.
   */
  private async reportStuck(now: number): Promise<void> {
    const raw = this.store.getFact('last_delivery')
    if (!raw) return
    const last = JSON.parse(raw) as { chatId: string; messageId: string; at: number }
    let text: string | null = null
    let key = ''

    const probe = this.freshProbe(now)
    const attention = this.store.getFact('attention')
    if (probe?.status === 'waiting' && this.probed && now - this.probed.waitingSince > 20_000) {
      key = `waiting:${this.probed.waitingSince}`
      let detail = ''
      if (attention) {
        const note = JSON.parse(attention) as { at: number; message: string }
        if (note.at >= this.probed.waitingSince - 30_000) detail = `: "${excerpt(note.message, 200)}"`
      }
      text = `(automatic) I am stopped at my own terminal (${probe.waitingFor ?? 'waiting for input'})${detail}. I cannot continue until someone answers it there.`
    } else if (!probe && attention) {
      const note = JSON.parse(attention) as { at: number; message: string }
      // only while it is still waiting: any activity after the notice means it was answered
      if (note.at >= this.lastSign() - 1000 && now - note.at > 20_000 && now - note.at < 6 * 60 * 60_000) {
        key = `attention:${note.at}`
        text = `(automatic) I am stopped at my own terminal, waiting for an answer there: "${excerpt(note.message, 200)}". I cannot continue until someone answers it.`
      }
    }
    const quiet = this.quietFor(now)
    if (!text && quiet > 0) {
      key = `quiet:${this.lastSign()}`
      text = `(automatic) I was handed a message ${Math.round(quiet / 60_000)} minutes ago and have shown no activity since. I may be stuck at a prompt in my own terminal, or my turn may have ended without my answering. Someone may need to look at my session.`
    }
    if (!text || this.store.getFact('stuck_reported') === key) return
    this.store.setFact('stuck_reported', key)
    try {
      const row = this.store.get(last.messageId)
      if (row && row.kind !== 'self') await this.transport.react(last.chatId, last.messageId, '⚠️')
      await this.send(last.chatId, { text })
    } catch (e) {
      this.log(`could not report a stuck session: ${e}`)
    }
  }

  /**
   * Said once by a session that was started afresh in place of one that could not go on, in the
   * chat where the old one stopped: people there should know it no longer remembers the talk.
   */
  async announceFreshStart(marker: string): Promise<void> {
    if (this.store.getFact('fresh_announced') === marker) return
    this.store.setFact('fresh_announced', marker)
    const raw = this.store.getFact('last_delivery')
    if (!raw) return
    const last = JSON.parse(raw) as { chatId: string }
    const reason = marker.slice(marker.indexOf(':') + 1) || 'a restart'
    try {
      await this.send(last.chatId, {
        text: `(automatic) I am back with a fresh session, started because ${reason}. I no longer remember our earlier conversation; the record of messages is intact, and the message that stopped me is marked ⚠️ and will not be retried. Ask again if you were waiting on me.`,
      })
    } catch (e) {
      this.log(`could not announce the fresh start: ${e}`)
    }
  }

  /**
   * Hands over, in one bundle, what was said in this agent's chats that it was not woken for.
   * Without this an agent only learns of such messages when it is next addressed in the same
   * chat, which may be never: a message that went to the wrong agent, or one that everyone took
   * to be someone else's, would sit unseen by the one agent who could have dealt with it.
   */
  private digest(now: number): void {
    const base = this.config.timing.digestMs
    if (base <= 0) return
    // an agent that keeps finding nothing in its digests gets them less often, up to eight
    // times the wait; one that acts gets them at the usual pace again
    if (this.lastToolAt > this.digests.actedAt) this.digests = { ignored: 0, actedAt: this.lastToolAt }
    const wait = base * 2 ** Math.min(this.digests.ignored, 3)
    const rows = this.store.unshownContext(60)
    if (rows.length === 0 || now - rows[0]!.createdAt < wait) return
    this.digests.ignored++
    const name = (id: string) => this.store.channel(id)?.name ?? null
    const parts: string[] = [
      '[Digest] Said in your chats since you last looked. None of it was addressed to you and none of it needs an outcome from you.',
      'Read it as you would catch up on a channel: if something concerns your work, or was meant for you and went to someone else, act on it. Otherwise do nothing.',
    ]
    const chats = [...new Set(rows.map(r => r.channelId))]
    for (const chat of chats) {
      parts.push('', `${place(this.store.channel(chat))} (chat_id ${chat}):`)
      for (const row of rows.filter(r => r.channelId === chat)) parts.push(`${contextLine(row, this.selfId, name)}  (id: ${row.id})`)
    }
    this.store.markShown(rows.map(r => r.id))
    this.emit({ content: parts.join('\n'), meta: { kind: 'digest', messages: String(rows.length), chats: String(chats.length) } })
    this.active()
  }

  private remind(now: number): void {
    const session = this.session(now)
    // a session that has gone quiet may have ended its turn unannounced: a reminder then wakes it
    // never while it is stopped on a failure or at its terminal: a reminder would only set off
    // the same failure again, or queue behind a dialog nobody is answering
    if (session.state === 'failed' || session.state === 'waiting') return
    if (session.state !== 'idle' && this.quietFor(now) === 0) return
    for (const row of this.store.open()) {
      if (row.kind !== 'admin' && row.kind !== 'member') continue
      // again after twice as long each time, and then no more
      if (row.nudges >= MAX_NUDGES || !row.deliveredAt) continue
      const wait = this.config.timing.nudgeAfterMs * 2 ** row.nudges
      if (now - Math.max(row.deliveredAt, row.nudgedAt ?? 0) < wait) continue
      this.store.countNudge(row.id, now)
      const minutes = Math.round((now - row.deliveredAt) / 60_000)
      this.emit({
        content:
          `[Reminder] This message from ${row.authorName} has had no outcome for ${minutes} minutes:\n` +
          `"${excerpt(row.content, 300)}"\n` +
          `Reply to it, or call mark with message_id ${row.id} (done, or no_reply_needed) so they can see it was handled.`,
        meta: { ...this.metaOf(row, this.store.channel(row.channelId)), kind: 'reminder' },
      })
      this.active()
    }
  }

  // ---------------------------------------------------------------- the session

  /** Notes that the session was just given something to do, or did something. */
  private active(byAgent = false): void {
    this.lastActivity = this.now()
    if (byAgent) this.lastToolAt = this.lastActivity
    const known = this.readSession()
    if (!known || known.state !== 'working') this.store.setFact('session', JSON.stringify({ state: 'working', at: this.lastActivity, hook: false }))
  }

  private readSession(): Session | null {
    const raw = this.store.getFact('session')
    if (!raw) return null
    try {
      return JSON.parse(raw) as Session
    } catch {
      return null
    }
  }

  /** Whether the agent is working, from what the hook last reported, else from recent activity. */
  session(now: number): Session {
    const hookSeen = this.store.getFact('hook_seen') !== null
    const known = this.readSession()
    const probe = this.freshProbe(now)
    if (probe) {
      const at = known?.at ?? this.lastActivity
      if (probe.status === 'waiting') return { state: 'waiting', at, hook: true, waitingFor: probe.waitingFor }
      if (probe.status === 'busy') return { state: 'working', at, hook: true }
      // idle. a turn that ended in an error stays "failed" until the next one starts
      return known?.state === 'failed' ? known : { state: 'idle', at, hook: true }
    }
    if (known && hookSeen) {
      const stale = known.state === 'working' && now - Math.max(known.at, this.lastActivity) > STALE_WORK_MS
      return stale ? { state: 'idle', at: known.at, hook: true } : known
    }
    const at = Math.max(known?.at ?? 0, this.lastActivity)
    return { state: now - at < ASSUMED_WORK_MS ? 'working' : 'idle', at, hook: false } as Session
  }

  /**
   * Parks the agent for a deploy: its session has ended after writing its handoff. Nothing is
   * handed over any more. Messages for it wait in the record, marked 💤 so their senders know, and
   * the session that starts after the restart gets them.
   */
  /**
   * Stops handing messages to the session: they wait in the record, marked with the parked
   * reaction, and the presence says why. For a deploy, and, behind a post office, while the
   * agent's link is down.
   */
  async park(why = 'Parked for a deploy: back soon'): Promise<void> {
    if (this.parkedAt !== null && why === this.parkedWhy) return
    this.parkedAt ??= this.now()
    this.parkedWhy = why
    this.log(`parked: ${why}`)
    await this.parkedTick(this.parkedAt)
  }

  /** Hands messages to the session again; those that waited go at the next tick. */
  unpark(): void {
    if (this.parkedAt === null) return
    this.parkedAt = null
    this.presence = { value: '', at: 0 }
    this.log('no longer parked')
  }

  isParked(): boolean {
    return this.parkedAt !== null
  }

  private parkedIds(): string[] {
    try {
      return JSON.parse(this.store.getFact('parked_ids') ?? '[]') as string[]
    } catch {
      return []
    }
  }

  private async parkedTick(now: number): Promise<void> {
    const marked = new Set(this.parkedIds())
    const waiting = this.store.due(now).filter(r => !marked.has(r.id) && r.kind !== 'agent' && r.kind !== 'self')
    for (const row of waiting) {
      marked.add(row.id)
      await this.signal(row, this.config.reactions.parked, true)
    }
    if (waiting.length > 0) this.store.setFact('parked_ids', JSON.stringify([...marked].slice(-500)))
    const value = `idle|${this.parkedWhy}`
    if (value === this.presence.value) return
    this.presence = { value, at: now }
    try {
      await this.transport.setPresence({ status: 'idle', text: this.parkedWhy })
    } catch (e) {
      this.log(`presence failed: ${e}`)
    }
  }

  private async showPresence(now: number): Promise<void> {
    const session = this.session(now)
    const waiting = this.store.open().filter(r => r.kind === 'admin' || r.kind === 'member').length
    let presence: Presence
    const quiet = this.quietFor(now)
    if (session.state === 'failed') presence = { status: 'idle', text: 'Stopped: last turn failed' }
    else if (session.state === 'waiting') presence = { status: 'idle', text: `Stopped at its terminal: ${session.waitingFor ?? 'waiting for input'}` }
    else if (quiet > 0) presence = { status: 'idle', text: `No sign of life for ${Math.round(quiet / 60_000)} min` }
    else if (session.state === 'working') presence = { status: 'dnd', text: waiting > 1 ? `Working · ${waiting} messages open` : 'Working' }
    else if (waiting > 0) presence = { status: 'idle', text: `${waiting} message${waiting === 1 ? '' : 's'} open` }
    else presence = { status: 'online', text: 'Available' }
    const value = `${presence.status}|${presence.text}`
    if (value === this.presence.value || now - this.presence.at < PRESENCE_EVERY_MS) return
    this.presence = { value, at: now }
    try {
      await this.transport.setPresence(presence)
    } catch (e) {
      this.log(`presence failed: ${e}`)
    }
  }

  // ---------------------------------------------------------------- what the agent can do

  /** Whether the agent may send to a chat: a channel it listens in, or a DM with someone on the team. */
  private async allowed(chatId: string): Promise<ChannelInfo> {
    const channel = await this.channelOf(chatId)
    if (!channel) throw new Error(`chat ${chatId} is not one this agent listens in`)
    if (channel.kind === 'dm') {
      const user = channel.dmUserId ?? ''
      await this.checkRoles(user, false)
      if (!this.config.admins.includes(user) && !this.isMember(user)) {
        throw new Error('DMs are only for people on the team')
      }
    }
    return channel
  }

  /**
   * Turns "@Name" into a real mention for the people and agents this agent knows, so that
   * naming someone the way one would in writing actually reaches them.
   */
  withMentions(text: string): string {
    const known = [...this.roster].filter(([id]) => id !== this.selfId).sort((a, b) => b[1].length - a[1].length)
    let out = text
    for (const [id, name] of known) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      out = out.replace(new RegExp(`@${escaped}(?![\\w])`, 'gi'), `<@${id}>`)
    }
    return out
  }

  /**
   * Messages in a chat from others that the session has not read: still waiting their turn, kept
   * as context and not yet shown, or handed over while the current turn was already under way.
   */
  private unseenIn(chatId: string): Row[] {
    const turn = this.turnStart()
    return this.store
      .recent(chatId, 30)
      .filter(r => r.kind !== 'self' && r.kind !== 'stranger' && r.deleted === 0 && !this.warned.has(r.id))
      .filter(
        r =>
          r.state === 'queued' ||
          (r.state === 'context' && r.shown === 0) ||
          // handed over during the turn: unseen until the session says it has read it
          (turn !== null && r.deliveredAt !== null && r.deliveredAt > turn + 2000 && !this.readIds.has(r.id)),
      )
  }

  /** Sends through the transport, remembering the message as this agent's own tool-sent one. */
  private async send(chatId: string, options: SendOptions): Promise<string> {
    this.sending++
    try {
      const id = await this.transport.send(chatId, options)
      this.sentIds.add(id)
      if (this.sentIds.size > 500) this.sentIds.delete(this.sentIds.values().next().value!)
      return id
    } finally {
      this.sending--
    }
  }

  /** When the turn the session is in began, if a hook is reporting turns; otherwise unknown. */
  private turnStart(): number | null {
    if (this.store.getFact('hook_seen') === null) return null
    const known = this.readSession()
    return known?.state === 'working' ? known.at : null
  }

  private sendable(file: string): void {
    checkSendable(file, this.config)
  }

  /** The files of a message, with fresh links to fetch them (Discord's links expire). */
  async attachmentsOf(chatId: string, messageId: string): Promise<Msg['attachments']> {
    await this.allowed(chatId)
    const found = (await this.transport.history(chatId, { around: messageId, limit: 3 })).find(m => m.id === messageId)
    if (!found) throw new Error(`no message ${messageId} in this chat`)
    return found.attachments
  }

  private async settle(row: Row, outcome: Outcome): Promise<void> {
    if (row.state !== 'delivered') return
    this.store.resolve(row.id, outcome, this.now())
    await this.settleParts(row.id, outcome)
    if (row.kind === 'agent') return
    await this.signal(row, this.config.reactions.seen, false)
    if (outcome === 'done') await this.signal(row, this.config.reactions.done, true)
    if (outcome === 'no_reply_needed') await this.signal(row, this.config.reactions.noted, true)
  }

  /** Which pieces wait for which message, kept in the record so that a restart in the middle of a burst loses none. */
  private savePieces(): void {
    this.store.setFact('pieces', JSON.stringify({ pieces: [...this.pieces], toMe: [...this.toMe], toRoute: [...this.toRoute] }))
  }

  private loadPieces(): void {
    try {
      const saved = JSON.parse(this.store.getFact('pieces') ?? 'null') as { pieces: [string, string[]][]; toMe: string[]; toRoute?: [string, number][] } | null
      if (!saved) return
      for (const [id, ids] of saved.pieces) if (this.store.get(id)?.state === 'queued') this.pieces.set(id, ids)
      for (const [id, at] of saved.toRoute ?? []) if (this.store.get(id)?.state === 'queued') this.toRoute.set(id, at)
      for (const id of saved.toMe) if (this.pieces.has(id)) this.toMe.add(id)
    } catch {
      // an unreadable record of pieces only costs the joining of pieces that were waiting
    }
  }

  /**
   * Stops the session's turn before a follow-up is handed over. The order matters: Escape is sent
   * only before the follow-up goes in, never after, so it cannot stop the turn that answers it.
   * A reply being sent is let finish first, and the follow-up waits until Claude Code says the
   * session is idle (or a few seconds pass). Escape on a session that has just gone idle does nothing.
   */
  private async interruptTurn(row: Row): Promise<boolean> {
    if (this.now() - this.interruptedAt < 2000) return false
    const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
    for (let i = 0; i < 50 && this.sending > 0; i++) await pause(200)
    this.interruptedAt = this.now()
    this.log(`interrupting the turn for a follow-up from ${row.authorName} (${row.id})`)
    try {
      await this.interrupter!()
    } catch (e) {
      this.log(`interrupt failed: ${e}`)
      return false
    }
    if (!this.probe) return true
    for (let i = 0; i < 12; i++) {
      await pause(500)
      const state = await this.probe().catch(() => null)
      if (state && state.status !== 'busy') {
        this.probed = null // what the session was doing before no longer holds
        return true
      }
    }
    this.log('the session still reports busy after the interrupt; handing the follow-up over anyway')
    return true
  }

  /** The pieces a message was handed over with, itself included; empty if it came whole. For tests. */
  piecesOf(id: string): string[] {
    return [...(this.together.get(id) ?? [])]
  }

  /** The other pieces of a message sent in pieces take the outcome one of them got. */
  private async settleParts(id: string, outcome: Outcome): Promise<void> {
    const group = this.together.get(id)
    if (!group) return
    for (const other of group) this.together.delete(other)
    for (const other of group) {
      const r = other === id ? null : this.store.get(other)
      if (!r || r.state !== 'delivered') continue
      this.store.resolve(r.id, outcome, this.now())
      await this.signal(r, this.config.reactions.seen, false)
    }
  }

  /**
   * Sends text to a chat. A reply to a named message settles that message; a plain message
   * settles everything open in the chat, since the agent has now spoken there.
   */
  async reply(chatId: string, text: string, replyTo?: string, files: string[] = []): Promise<string> {
    await this.allowed(chatId)
    if (!text.trim() && files.length === 0) throw new Error('nothing to send')
    for (const file of files) this.sendable(file)
    // what a person sees before pressing send: anything said here since they last looked.
    // without this, two agents answering at once keep replying to a state the other has left
    const unseen = this.unseenIn(chatId)
    if (unseen.length > 0) {
      for (const row of unseen) this.warned.add(row.id)
      this.store.markShown(unseen.filter(r => r.state === 'context').map(r => r.id))
      const name = (id: string) => this.store.channel(id)?.name ?? null
      return [
        `NOT SENT. ${unseen.length === 1 ? 'A message has' : `${unseen.length} messages have`} arrived in this chat since you last read it:`,
        ...unseen.map(r => `${contextLine(r, this.selfId, name)}  (id: ${r.id})`),
        'If what you wrote still stands, call reply again with the same text and it will be sent. If these change your answer, revise it first.',
      ].join('\n')
    }
    const parts = await compose(text, t => this.withMentions(t), { log: this.log })
    // a reply arrow is for pointing back past other messages. answering the latest message in a
    // chat is just talking, as people do, so it goes out plain; it still settles that message
    const latest = this.store.recent(chatId, 1)[0]
    const quote = replyTo && latest?.id !== replyTo ? replyTo : undefined
    const ids: string[] = []
    for (let i = 0; i < parts.length; i++) {
      ids.push(
        await this.send(chatId, { ...parts[i]!, replyTo: i === 0 ? quote : undefined, files: i === 0 ? files : undefined }),
      )
    }
    this.active(true)
    // a reply to a named message settles that one; a plain message settles what the agent had
    // in front of it in this chat, not what arrived while it was busy and it has not read yet
    const target = replyTo ? this.store.get(replyTo) : null
    const seenBy = this.turnStart()
    const settled = replyTo
      ? target?.state === 'delivered' ? [target] : []
      : this.store.open(chatId).filter(r => seenBy === null || (r.deliveredAt ?? 0) <= seenBy + 2000 || this.readIds.has(r.id))
    for (const row of settled) await this.settle(row, 'replied')
    const left = this.store.open(chatId).length
    const sent = ids.length === 1 ? `sent (id: ${ids[0]})` : `sent ${ids.length} parts (ids: ${ids.join(', ')})`
    return left > 0 ? `${sent}. ${left} other message${left === 1 ? '' : 's'} in this chat still open.` : sent
  }

  /**
   * Hands a message the router gave this agent back to the router, to go to another agent. With
   * nobody left, the sender is told nobody took it, with everyone's reasons.
   */
  async pass(chatId: string, messageId: string, reason: string, suggest?: string): Promise<string> {
    if (!this.config.features.pass || !this.passer) throw new Error('passing is not switched on here')
    const row = this.store.get(messageId)
    if (!row || row.channelId !== chatId) throw new Error(`no message ${messageId} in that chat`)
    if (row.state !== 'delivered') return `message ${messageId} has no open outcome, so there is nothing to pass`
    // a message named for this agent can be passed too: "not you, one of the others please"
    if (!this.given.has(row.id) && row.addressed !== 'you') return `message ${messageId} was not given to you by the router or addressed to you, so it cannot be passed: answer or mark it`
    return this.passOn(row, reason, suggest)
  }

  private async passOn(row: Row, reason: string, suggest?: string): Promise<string> {
    this.given.delete(row.id)
    const answer = await this.passer!({ message: row.id, agent: this.selfId, reason: reason.slice(0, 300), suggest, ...(row.addressed === 'you' ? { addressed: true } : {}) })
    if (!answer) return 'the router could not be reached, so the message is still yours: answer or mark it'
    this.store.resolve(row.id, 'passed', this.now())
    await this.settleParts(row.id, 'passed')
    await this.signal(row, this.config.reactions.seen, false)
    this.active(true)
    if (answer.next) return `passed to ${answer.next}`
    if (answer.stillHeld) return 'every agent has had it, and another agent still has it open, so it is left with them'
    // every agent has had it: the person who asked hears so, and why, instead of silence
    const lines = answer.reasons.map(r => `- ${r}`)
    await this.send(row.channelId, {
      text: `(automatic) None of us took this on. What each agent said:\n${lines.join('\n')}`.slice(0, 1900),
      replyTo: row.id,
    })
    return 'every agent has passed it, so the sender has been told nobody took it, with the reasons'
  }

  /** A message another agent passed to this one: it is handed over as if the router had picked this agent. */
  async onHandover(messageId: string, from: string, reason: string): Promise<void> {
    const row = this.store.get(messageId)
    if (!row || row.state === 'delivered' || row.state === 'resolved') return
    this.handedOver.set(row.id, { from, reason })
    this.given.add(row.id)
    this.store.setState(row.id, 'queued', this.now())
    await this.tick()
  }

  /** A message the router gave this agent, left without an outcome while the agent is not working on anything, is passed on. */
  private async passSilent(now: number): Promise<void> {
    const wait = this.config.timing.passAfterMs
    if (!this.config.features.pass || !this.passer || wait <= 0) return
    for (const id of [...this.given]) {
      const row = this.store.get(id)
      if (!row || row.state === 'resolved') {
        this.given.delete(id)
        continue
      }
      if (row.state !== 'delivered' || now - (row.deliveredAt ?? now) < wait) continue
      if (this.session(now).state === 'working') continue
      await this.passOn(row, `${this.transport.me().name} gave no answer within ${Math.round(wait / 60_000)} minutes`)
    }
  }

  /** Gives messages an outcome without a reply, so the people who sent them can see it. */
  async mark(chatId: string, outcome: 'done' | 'no_reply_needed', messageId?: string): Promise<string> {
    const rows = messageId ? [this.store.get(messageId)].filter((r): r is Row => r !== null) : this.store.open(chatId)
    const open = rows.filter(r => r.state === 'delivered')
    if (open.length === 0) return messageId ? `message ${messageId} has no open outcome to set` : 'nothing open in this chat'
    for (const row of open) await this.settle(row, outcome)
    this.active(true)
    return `marked ${open.length} message${open.length === 1 ? '' : 's'} ${outcome}`
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<string> {
    await this.allowed(chatId)
    await this.transport.react(chatId, messageId, emoji)
    return 'reacted'
  }

  async editMessage(chatId: string, messageId: string, text: string): Promise<string> {
    await this.allowed(chatId)
    const laid = await compose(text, t => this.withMentions(t), { log: this.log })
    if (laid.length !== 1) throw new Error(`too long for one message (${text.length} characters, max ${MESSAGE_LIMIT}): shorten it, or send the rest as a reply`)
    try {
      await this.transport.edit(chatId, messageId, laid[0]!.text, laid[0]!.parts)
    } catch (e) {
      if (!laid[0]!.parts) throw e
      // Discord may refuse to turn an old message into one with images: tables go in as code blocks
      this.log(`edit with a table image failed, editing as text: ${e}`)
      const [plain] = await compose(text, t => this.withMentions(t), { images: false })
      await this.transport.edit(chatId, messageId, plain!.text)
    }
    return `edited (id: ${messageId})`
  }

  /** Reads a chat's history from Discord, with who replied to what and the names behind the ids. */
  async fetchMessages(chatId: string, query: { limit?: number; before?: string; after?: string; around?: string }): Promise<string> {
    await this.allowed(chatId)
    // asked afresh: tags and names change
    const channel = (await this.transport.channel(chatId)) ?? this.store.channel(chatId)
    if (channel) this.store.saveChannel(channel)
    const limit = Math.max(1, Math.min(query.limit ?? 20, 100))
    const messages = await this.transport.history(chatId, { ...query, limit })
    if (messages.length === 0) return '(no messages)'
    await this.checkAuthors(messages)
    const byId = new Map(messages.map(m => [m.id, m]))
    const lines = messages.map(m => {
      const kind = this.kindOf(m.authorId, m.authorIsBot, m.webhook)
      const who = kind === 'self' ? 'you' : `${m.authorName} (${roleWord(kind)})`
      if (kind === 'stranger') {
        return `[${new Date(m.createdAt).toISOString()}] (someone outside the team; text withheld)  (id: ${m.id})`
      }
      let reply = ''
      const targetIsStranger = m.replyToAuthorId ? this.kindOf(m.replyToAuthorId, false, byId.get(m.replyToId ?? '')?.webhook) === 'stranger' : false
      if (m.replyToId && targetIsStranger) reply = ' ↩ someone outside the team'
      else if (m.replyToId) {
        const target = byId.get(m.replyToId)
        const name = m.replyToAuthorName ?? target?.authorName
        reply = ` ↩ ${name ? name + ': ' : ''}"${excerpt(m.replyToText ?? target?.content ?? '…', 60)}"`
      }
      const names = m.mentions.reduce((text, x) => text.replaceAll(`<@${x.id}>`, `@${x.name}`), textOf(m))
      const attachments = m.attachments.length > 0 ? ` +${m.attachments.length}att` : ''
      const edited = (m.editedAt ? ' (edited)' : '') + (m.pinned ? ' (pinned)' : '')
      const reactions = m.reactions && m.reactions.length > 0 ? `  [${m.reactions.map(r => `${r.emoji}×${r.count}`).join(' ')}]` : ''
      return `[${new Date(m.createdAt).toISOString()}] ${who}${reply}: ${names.replace(/[\r\n]+/g, ' ⏎ ')}${edited}${reactions}  (id: ${m.id}${attachments})`
    })
    const first = messages[0]!.id
    const lastId = messages[messages.length - 1]!.id
    const tags = channel?.tags && channel.tags.length > 0 ? `; tags: ${channel.tags.join(', ')}` : ''
    lines.push(`(${place(channel)}${tags}; older: before=${first}; newer: after=${lastId})`)
    return lines.join('\n')
  }

  /** Searches the record this agent has kept, which Discord itself does not let a bot do. */
  searchMessages(text: string, chatId?: string, limit = 20): string {
    const rows = this.store.search(text, chatId, Math.max(1, Math.min(limit, 50)))
    if (rows.length === 0) return `(nothing in the record matches "${text}")`
    const name = (id: string) => this.store.channel(id)?.name ?? null
    return rows
      .map(r => `[${new Date(r.createdAt).toISOString()}] ${place(this.store.channel(r.channelId))} ${contextLine(r, this.selfId, name).slice(6)}  (id: ${r.id}, chat: ${r.channelId})`)
      .join('\n')
  }

  /** What is open, what is waiting its turn, and where this agent listens. */
  async status(): Promise<string> {
    const now = this.now()
    const open = this.store.open()
    const lines: string[] = []
    const session = this.session(now)
    lines.push(`Session: ${session.state}${session.hook ? '' : ' (estimated: no hook is reporting)'}`)
    lines.push(open.length === 0 ? 'Open messages: none' : `Open messages: ${open.length}`)
    for (const row of open) {
      const age = Math.round((now - (row.deliveredAt ?? now)) / 60_000)
      lines.push(`  ${row.authorName} in ${place(this.store.channel(row.channelId))}, ${age} min ago: "${excerpt(row.content, 100)}" (id: ${row.id}, chat: ${row.channelId})`)
    }
    const queued = this.store.due(Number.MAX_SAFE_INTEGER)
    if (queued.length > 0) lines.push(`Waiting their turn: ${queued.length}`)
    const team = [...this.roster].filter(([id]) => id !== this.selfId)
    // who is in the server and who is online, where the platform shows this bot that
    let members: { id: string; name: string; bot: boolean; status?: string }[] = []
    try {
      members = await this.transport.members()
    } catch {}
    const online = new Map(members.map(m => [m.id, m.status]))
    if (team.length > 0) {
      lines.push('People and agents (write @ and the name in a message to mention one):')
      for (const [id, name] of team) {
        const status = online.get(id)
        lines.push(`  ${name} (${roleWord(this.kindOf(id, false))}${status ? ', ' + status : ''}, user id: ${id})`)
      }
    }
    const others = members.filter(m => !this.roster.has(m.id) && m.id !== this.selfId)
    if (others.length > 0) {
      lines.push(`Also in the server, not on the team (their messages are not shown to you): ${others.slice(0, 40).map(m => m.name + (m.status ? ` (${m.status})` : '')).join(', ')}`)
    }
    const channels = this.store.channels().filter(c => c.name)
    lines.push(`Listening in ${channels.length} chats:`)
    for (const c of channels.slice(0, 60)) {
      const tags = c.tags && c.tags.length > 0 ? `, ${c.kind === 'forum' ? 'offers tags' : 'tags'}: ${c.tags.join(', ')}` : ''
      lines.push(`  ${place(c)} (${c.kind}, chat: ${c.id}${tags})`)
    }
    return lines.join('\n')
  }

  async createThread(chatId: string, name: string, messageId?: string): Promise<string> {
    await this.allowed(chatId)
    const id = await this.transport.createThread(chatId, name, messageId)
    const info = await this.transport.channel(id)
    if (info) this.store.saveChannel(info)
    return `thread created (chat: ${id}). Reply there with that chat id.`
  }

  async createForumPost(chatId: string, title: string, text: string, tags: string[] = []): Promise<string> {
    await this.allowed(chatId)
    // a forum post opens with plain text, so its tables are code blocks however wide they are
    const parts = (await compose(text, t => this.withMentions(t), { images: false })).map(p => p.text)
    const id = await this.transport.createForumPost(chatId, title, parts[0] ?? '', tags)
    const info = await this.transport.channel(id)
    if (info) this.store.saveChannel(info)
    for (const part of parts.slice(1)) await this.send(id, { text: part })
    return `forum post created (chat: ${id}). Reply there with that chat id.`
  }

  /**
   * Logs a paper cut in the paper-cuts forum, for the admin to triage. The open cuts are shown
   * first: the same cut gets a +1 in its post (same_as) rather than a second post, so the common
   * ones stand out. A post the admin closed, or tagged won't fix or fixed, is no longer open.
   */
  async paperCut(cut: PaperCut): Promise<string> {
    const forum = this.config.paperCuts
    if (!forum) throw new Error('no paper-cuts forum is set up')
    const me = this.transport.me().name
    const body = [
      `**What happened:** ${cut.what}`,
      `**How often:** ${cut.howOften}`,
      `**What it cost:** ${cut.cost}`,
      ...(cut.fix ? [`**A fix that might work:** ${cut.fix}`] : []),
    ].join('\n')
    if (cut.sameAs) {
      const found = (await this.openCuts(forum)).find(c => c.id === cut.sameAs)
      if (!found) throw new Error(`${cut.sameAs} is not an open paper cut; call paper_cut without same_as to see the open ones`)
      for (const part of await compose(`**+1 from ${me}**\n${body}`, t => this.withMentions(t), { log: this.log })) await this.send(found.id, part)
      return `+1 added to the paper cut "${found.name}" (chat: ${found.id})`
    }
    if (!cut.isNew) {
      const open = await this.openCuts(forum)
      if (open.length > 0) {
        return [
          'Nothing is posted yet. These paper cuts are open:',
          ...open.slice(0, 60).map(c => `- "${c.name}" (same_as: ${c.id}${c.tags?.length ? `; tags: ${c.tags.join(', ')}` : ''})`),
          'If yours is one of these, call paper_cut again with the same fields and same_as set to its id: your +1 says how it hit you. If it is new, call again with new: true.',
        ].join('\n')
      }
    }
    const posted = await this.createForumPost(forum, cut.title.slice(0, 100), `${body}\n\n_Logged by ${me}_`, cut.tags ?? [])
    return `paper cut logged: ${posted}`
  }

  /** The paper cuts still open: posts in the forum that are not archived, won't fix or fixed. */
  private async openCuts(forum: string): Promise<ChannelInfo[]> {
    return (await this.transport.listChannels()).filter(
      c => c.kind === 'forum_post' && c.parentId === forum && !(c.tags ?? []).some(t => CLOSED_CUT_TAGS.includes(t.toLowerCase())),
    )
  }

  /** Opens a DM with someone on the team, so the agent can start a private conversation. */
  async openDm(userId: string): Promise<string> {
    await this.checkRoles(userId, false)
    if (!this.config.admins.includes(userId) && !this.isMember(userId)) {
      throw new Error('DMs are only for people on the team')
    }
    const id = await this.transport.openDm(userId)
    const info = await this.transport.channel(id)
    if (info) this.store.saveChannel(info)
    return `DM open (chat: ${id}). Send with reply.`
  }

  async download(chatId: string, messageId: string): Promise<string> {
    await this.allowed(chatId)
    const paths = await this.transport.download(chatId, messageId, join(this.config.stateDir, 'inbox'))
    return paths.length === 0 ? 'message has no attachments' : `downloaded ${paths.length} attachment(s):\n${paths.map(p => '  ' + p).join('\n')}`
  }

  /** Passes a permission prompt on to the admins, who alone may answer it. */
  async askPermission(request: PermissionRequest): Promise<void> {
    this.pendingPermissions.set(request.requestId.toLowerCase(), request.toolName)
    await this.transport.askPermission(this.config.admins, request)
  }

  /**
   * The session has read this message. Only a hosted session can say so (the CLI reports when each
   * message starts, including one folded into a running turn); a plain reply then settles it like
   * one the agent had in front of it when its turn began.
   */
  markRead(messageId: string): void {
    this.readIds.add(messageId)
    if (this.readIds.size > 1000) this.readIds.delete(this.readIds.values().next().value!)
  }

  /** What the Stop hook asks: messages from people still open, as a reason not to stop yet. */
  openForPeople(): Row[] {
    return this.store.open().filter(r => r.kind === 'admin' || r.kind === 'member')
  }
}

export { clock, idAfter }

/** Refuses to upload the harness's own state or anything that holds the bot's token. */
export function checkSendable(file: string, config: Pick<Config, 'stateDir' | 'protectedPaths'>): void {
  let real: string
  try {
    real = realpathSync(file)
  } catch {
    throw new Error(`no such file: ${file}`)
  }
  const within = (dir: string) => {
    try {
      const base = realpathSync(dir)
      return real === base || real.startsWith(base + sep)
    } catch {
      return false
    }
  }
  const inbox = within(join(config.stateDir, 'inbox'))
  const guarded = [config.stateDir, join(homedir(), '.config', 'switchboard'), join(homedir(), '.claude', 'channels'), ...config.protectedPaths]
  if (!inbox && guarded.some(within)) throw new Error(`refusing to send harness state or credentials: ${file}`)
}

