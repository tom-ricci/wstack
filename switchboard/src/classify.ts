/**
 * Who a message is from and whom it is for, as one agent's harness sees it, and what happens to it
 * first: handed over, kept as context, or only recorded. The rest of the harness (core.ts) acts on
 * what this says. It reads the record and asks the platform about roles; it writes nothing.
 */

import type { Config } from './config.ts'
import { idAfter, type Store } from './store.ts'
import { isPerson, type Addressed, type ChannelInfo, type MessageState, type Msg, type SenderKind, type Transport } from './types.ts'

/** What every line the harness posts on an agent's behalf starts with. */
const AUTOMATIC = /^\(automatic\)/
/** How long a conversation between two parties is taken to continue without naming anyone. */
const CONTINUITY_MS = 10 * 60_000
/** How long a message waits for the router's decision before agents fall back to taking turns. */
export const ROUTER_WAIT_MS = 15_000
/** How long a check that someone holds a member role holds before it is asked again. */
const ROLE_CHECK_MS = 60_000
/**
 * How long a check that they don't holds: short, so someone given the role a moment after
 * speaking is heard the next time, while a stranger posting fast is not asked about every time.
 */
const NO_ROLE_CHECK_MS = 5_000

/** A simple stable hash, so every agent computes the same answering order for a message. */
function hash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export class Classifier {
  /** Who holds a member role (config.memberRoles), as last checked: user id → whether, and when. */
  private roleChecks = new Map<string, { member: boolean; at: number }>()
  private roleLookups = new Map<string, Promise<void>>()

  constructor(
    private config: Config,
    private store: Store,
    private transport: Transport,
    private now: () => number,
    private log: (line: string) => void,
  ) {}

  private get selfId(): string {
    return this.transport.me().id
  }

  kindOf(authorId: string, webhook = false): SenderKind {
    if (authorId === this.selfId) return 'self'
    if (this.config.agents.includes(authorId)) return 'agent'
    // someone named in the configuration is who the configuration says, bot or not: a bridge
    // or a test driver can be a member. any other bot is a stranger
    if (this.config.admins.includes(authorId)) return 'admin'
    if (this.isMember(authorId)) return 'member'
    // a webhook in a channel listened in was made there by someone who runs the server: what it
    // posts counts as a member's message (Thomas: "a message is a message"), and can wake an agent
    if (webhook) return 'member'
    return 'stranger'
  }

  /** A person on the team who is not an admin: named in the configuration, or holding a member role when last checked. */
  isMember(userId: string): boolean {
    return this.config.members.includes(userId) || this.roleChecks.get(userId)?.member === true
  }

  /**
   * Asks the platform whether this person holds one of the member roles, unless that was asked
   * lately (a minute for yes, five seconds for no), so kindOf knows. Bots and webhooks never count by role, nor does anyone
   * the configuration already names. When the platform cannot be asked, the person is not a
   * member: what they say then is recorded as a stranger's and never delivered.
   */
  async checkRoles(userId: string, bot: boolean): Promise<void> {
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
  async checkAuthors(messages: Msg[]): Promise<void> {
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

  /** Whether a missed message would be handed to the session on its own, not just kept as context. */
  wouldDeliver(msg: Msg, channel: ChannelInfo | null): boolean {
    if (msg.system) return false
    const kind = this.kindOf(msg.authorId, msg.webhook)
    const addressed = this.addressedOf(msg, channel)
    if (isPerson(kind)) return addressed !== 'someone_else'
    return kind === 'agent' && addressed === 'you' && channel?.kind !== 'dm'
  }

  /**
   * What happens first to a message that was just heard: whether it is handed over (queued, and
   * from when), kept as context or only recorded, and whether the router is asked about it.
   * has.router: there is one to ask. has.contextOnly: it was missed while this agent was away, and
   * is older than the few that are handed over on their own.
   */
  starts(
    msg: Msg, channel: ChannelInfo | null, kind: SenderKind, addressed: Addressed, now: number, has: { router: boolean; contextOnly?: boolean },
  ): { state: MessageState; dueAt: number | null; routed: boolean } {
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
    } else if (kind === 'agent' && has.router && !has.contextOnly) {
      // a fellow agent's message goes through the router, whoever it names: agents can wait the
      // moment it takes, and the router may have a word for them about a loop. one that names
      // this agent, or everyone, is handed over once the router has answered, or after the wait;
      // any other only if the router picks this agent
      if (addressed === 'you' || addressed === 'everyone') {
        state = 'queued'
        dueAt = now + ROUTER_WAIT_MS
      } else state = 'context'
      routed = true
    } else if (addressed === 'someone_else' || has.contextOnly) {
      state = addressed === 'you' ? 'queued' : 'context'
      if (state === 'queued') dueAt = now
      // a person's message for another agent reaches that agent at once; the router is asked
      // whether anyone else needs it as well. it stays context here unless the router says so
      if (addressed === 'someone_else' && !has.contextOnly && has.router && kind !== 'agent' && this.holdersOf(msg).length > 0) routed = true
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
      if (fromAgent && !forMe) state = 'context'
      // in a team where the others are not on switchboard, nobody would take turns on it
      else if (!fromAgent && this.config.features.addressedOnly && addressed !== 'everyone') state = 'context'
      else {
        state = 'queued'
        // turns are taken on missed messages too: agents that come back together would otherwise all answer
        dueAt = now + this.rank(msg) * this.config.timing.staggerMs
        // with a router, a person's message waits for its decision instead; taking turns is
        // what happens if the decision does not come
        if (has.router && !fromAgent) {
          dueAt += ROUTER_WAIT_MS
          routed = true
        }
      }
    }
    return { state, dueAt, routed }
  }
}
