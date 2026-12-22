/**
 * Who a message is from and whom it is for, as one agent's harness sees it, and what happens to it
 * first: handed over, kept as context, or only recorded. The rest of the harness (core.ts) acts on
 * what this says. It reads the record and asks the platform about roles; it writes nothing.
 */

import type { Config } from '@wstack/common/config.ts'
import type { Store } from '@wstack/common/store.ts'
import { isCallerId } from './lines.ts'
import { isPerson, type Addressed, type ChannelInfo, type MessageState, type Msg, type SenderKind, type Transport } from '@wstack/common/types.ts'

/** What every line the harness posts on an agent's behalf starts with. */
export const AUTOMATIC = /^\(automatic\)/
/** How long a message waits for the router's decision before every agent has it. */
export const ROUTER_WAIT_MS = 15_000
/** How long a check that someone holds a member role holds before it is asked again. */
const ROLE_CHECK_MS = 60_000
/**
 * How long a check that they don't holds: short, so someone given the role a moment after
 * speaking is heard the next time, while a stranger posting fast is not asked about every time.
 */
const NO_ROLE_CHECK_MS = 5_000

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

  /** The program that posted this, through the office bot in the channel set for it. Null: none did. */
  programOf(authorId: string, channelId: string): string | null {
    return this.config.programPosts?.find(p => p.author === authorId && p.channel === channelId)?.program ?? null
  }

  /** channelId: where they said it, which decides for a program's posts alone. */
  kindOf(authorId: string, webhook = false, channelId?: string): SenderKind {
    if (authorId === this.selfId) return 'self'
    if (this.config.agents.includes(authorId)) return 'agent'
    // the post office gives a caller on a line an id of this shape, and no one else (lines.ts)
    if (isCallerId(authorId)) return 'cli'
    // someone named in the configuration is who the configuration says, bot or not: a bridge
    // or a test driver can be a member. any other bot is a stranger
    if (this.config.admins.includes(authorId)) return 'admin'
    if (this.isMember(authorId)) return 'member'
    // a webhook in a channel listened in was made there by someone who runs the server: what it
    // posts counts as a member's message, and can wake an agent
    if (webhook) return 'member'
    // so does what a program posts through the office bot, in its own channel
    if (channelId !== undefined && this.programOf(authorId, channelId)) return 'member'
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
    if (channel?.kind === 'dm' || channel?.kind === 'line') return 'you'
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

  /** Whether a missed message would be handed to the session on its own, not just kept as context. */
  wouldDeliver(msg: Msg, channel: ChannelInfo | null): boolean {
    if (msg.system) return false
    const kind = this.kindOf(msg.authorId, msg.webhook, msg.channelId)
    const addressed = this.addressedOf(msg, channel)
    if (isPerson(kind)) return addressed !== 'someone_else'
    if (kind === 'cli') return channel?.kind === 'line'
    return kind === 'agent' && addressed === 'you' && channel?.kind !== 'dm'
  }

  /** How many of the office's agents are in a chat, this one among them; the post office knows. */
  agentsIn: (channelId: string) => number = () => this.config.agents.length + 1

  /** The agents here went on with a loop after they were told (loops.ts): `at` is the last message of it. */
  holdLoop(channelId: string, at: number): void {
    this.store.setFact(`loop:${channelId}`, String(at))
  }

  /**
   * Whether what agents say in a chat wakes nobody just now: they are in a loop and were told so,
   * or they are past the hour's limit (timing.agentMessagesPerHour, for each agent there). Counted
   * from when the message was written, not from now: one read while catching up belongs to the run
   * it was written in.
   */
  private agentsHeld(msg: Msg): boolean {
    const { agentMessagesPerHour, agentRunGapMs } = this.config.timing
    const run = this.store.agentRun(msg.channelId, msg.createdAt, agentRunGapMs)
    if (run.count === 0) return false
    if (run.since <= Number(this.store.getFact(`loop:${msg.channelId}`) ?? 0)) return true
    // a line has one agent and its caller; two at least, or there would be nobody to talk to
    return agentMessagesPerHour > 0 && run.lastHour >= agentMessagesPerHour * Math.max(2, this.agentsIn(msg.channelId))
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
    } else if (kind === 'cli') {
      // a caller on its line: for this agent alone, and at once, unless the two have gone back and
      // forth in a loop or too fast (as between agents)
      if (channel?.kind !== 'line') state = 'recorded'
      else if (this.agentsHeld(msg)) state = 'context'
      else {
        state = 'queued'
        dueAt = now
      }
    } else if (channel?.kind === 'dm' && kind === 'agent') {
      state = 'recorded' // agents do not DM each other
    } else if (kind === 'agent' && AUTOMATIC.test(msg.content)) {
      // a fellow agent's harness speaking, not the agent. these lines are for people. handed to
      // other agents they start turns, and when those fail too every agent ends up announcing
      // its failure to the others in a loop
      state = 'context'
    } else if (kind === 'agent' && this.agentsHeld(msg)) {
      // a loop they didn't stop, or too many messages in an hour: nothing more from agents wakes
      // anyone here, not even a mention, until a person speaks, or the chat has gone quiet for a
      // while, or the hour has room again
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
      // fellow agent it does only when it calls on everyone; otherwise it waits as context for
      // the next delivery, so one answer does not wake every agent
      const fromAgent = kind === 'agent'
      if (fromAgent && addressed !== 'everyone') state = 'context'
      else {
        state = 'queued'
        dueAt = now
        // with a router, a person's message waits for its decision; if none comes, every agent
        // has it (the router's own fallback, router.ts)
        if (has.router && !fromAgent) {
          dueAt += ROUTER_WAIT_MS
          routed = true
        }
      }
    }
    return { state, dueAt, routed }
  }
}
