/**
 * A chat platform that lives in memory, for tests and for trying the harness against a real
 * Claude Code session without touching Discord. Several agents can share one FakeServer, each
 * through its own FakeTransport, the way several bots share a Discord server.
 */

import type {
  ChannelInfo, HistoryQuery, Mention, Msg, PermissionRequest, Part, Presence, Reaction, SendOptions,
  Transport, TransportHandlers,
} from './types.ts'
import { DEFAULT_FEATURES, DEFAULT_REACTIONS, DEFAULT_TIMING, type Config, type Features, type Timing } from './config.ts'
import { idAfter } from './store.ts'

/**
 * A harness config for a test: what a team that sets nothing gets, with nobody on the team and
 * nowhere to listen until the test says so. timing and features are laid over the defaults.
 */
export function testConfig(over: Omit<Partial<Config>, 'timing' | 'features'> & { timing?: Partial<Timing>; features?: Partial<Features> } = {}): Config {
  return {
    token: 'x', stateDir: '/tmp/wstack-test', admins: [], members: [], memberRoles: [], agents: [], servers: [], channels: [], readOnly: [],
    reactions: { ...DEFAULT_REACTIONS }, intents: { members: false, presence: false }, protectedPaths: [],
    ...over,
    timing: { ...DEFAULT_TIMING, ...over.timing },
    features: { ...DEFAULT_FEATURES, ...over.features },
  }
}

export type FakeUser = { id: string; name: string; bot: boolean }

export class FakeServer {
  users = new Map<string, FakeUser>()
  channels = new Map<string, ChannelInfo>()
  messages: Msg[] = []
  /** messageId → emoji → user ids */
  reactions = new Map<string, Map<string, Set<string>>>()
  presences = new Map<string, Presence>()
  /** serverId → userId → the role ids they hold there; anyone not listed is not in that server. */
  roles = new Map<string, Map<string, string[]>>()
  /** How many times each transport asked for someone's roles, for tests. */
  roleLookups = 0
  permissionPrompts: { userIds: string[]; request: PermissionRequest }[] = []
  private listeners = new Map<string, TransportHandlers>()
  private nextId = 1000
  now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  id(): string {
    return String(++this.nextId)
  }

  addUser(id: string, name: string, bot = false): FakeUser {
    const user = { id, name, bot }
    this.users.set(id, user)
    return user
  }

  addChannel(info: ChannelInfo): ChannelInfo {
    this.channels.set(info.id, info)
    return info
  }

  /** A person answers a permission prompt with its buttons, maybe with a note: the bot that asked hears it. */
  answerPermission(botId: string, requestId: string, allow: boolean, by: string, note?: string): void {
    this.listeners.get(botId)?.onPermissionAnswer(requestId, allow, by, note, this.users.get(by)?.name)
  }

  listen(userId: string, handlers: TransportHandlers | null): void {
    if (handlers) this.listeners.set(userId, handlers)
    else this.listeners.delete(userId)
  }

  private canSee(userId: string, channel: ChannelInfo): boolean {
    return channel.kind !== 'dm' || channel.dmUserId === userId || channel.id.includes(userId)
  }

  private mentionsIn(text: string): Mention[] {
    const mentions: Mention[] = []
    for (const m of text.matchAll(/<@(\w+)>/g)) {
      const user = this.users.get(m[1]!)
      if (user && !mentions.some(x => x.id === user.id)) mentions.push({ id: user.id, name: user.name, bot: user.bot })
    }
    return mentions
  }

  /** Posts a message as a user. Mentions are found in the text as <@id>, as on Discord. */
  post(authorId: string, channelId: string, text: string, options: { replyTo?: string; everyone?: boolean; roles?: string[]; attachments?: Msg['attachments']; webhook?: boolean } = {}): Msg {
    const author = this.users.get(authorId)
    if (!author) throw new Error(`no user ${authorId}`)
    const mentions = this.mentionsIn(text)
    const target = options.replyTo ? this.messages.find(m => m.id === options.replyTo) : undefined
    const msg: Msg = {
      id: this.id(),
      channelId,
      authorId,
      authorName: author.name,
      authorIsBot: author.bot,
      content: text,
      createdAt: this.now(),
      replyToId: options.replyTo,
      replyToAuthorId: target?.authorId,
      replyToAuthorName: target?.authorName,
      replyToText: target?.content,
      mentions,
      mentionRoleIds: options.roles ?? [],
      mentionEveryone: options.everyone ?? /@everyone|@here/.test(text),
      attachments: options.attachments ?? [],
      ...(options.webhook ? { webhook: true } : {}),
    }
    this.messages.push(msg)
    const channel = this.channels.get(channelId)
    for (const [userId, handlers] of this.listeners) {
      if (channel && this.canSee(userId, channel)) handlers.onMessage(structuredClone(msg))
    }
    return msg
  }

  editMessage(messageId: string, text: string): void {
    const msg = this.messages.find(m => m.id === messageId)
    if (!msg) throw new Error(`no message ${messageId}`)
    msg.content = text
    msg.mentions = this.mentionsIn(text)
    msg.editedAt = this.now()
    for (const handlers of this.listeners.values()) handlers.onEdit(structuredClone(msg))
  }

  deleteMessage(messageId: string): void {
    const index = this.messages.findIndex(m => m.id === messageId)
    if (index < 0) return
    const [msg] = this.messages.splice(index, 1)
    for (const handlers of this.listeners.values()) handlers.onDelete(msg!.channelId, messageId)
  }

  addReaction(userId: string, messageId: string, emoji: string): void {
    const msg = this.messages.find(m => m.id === messageId)
    const user = this.users.get(userId)
    if (!msg || !user) throw new Error('no such message or user')
    let byEmoji = this.reactions.get(messageId)
    if (!byEmoji) this.reactions.set(messageId, (byEmoji = new Map()))
    let who = byEmoji.get(emoji)
    if (!who) byEmoji.set(emoji, (who = new Set()))
    who.add(userId)
    const reaction: Reaction = { channelId: msg.channelId, messageId, userId, userName: user.name, userIsBot: user.bot, emoji }
    for (const [listener, handlers] of this.listeners) if (listener !== userId) handlers.onReaction(reaction)
  }

  removeReaction(userId: string, messageId: string, emoji: string): void {
    this.reactions.get(messageId)?.get(emoji)?.delete(userId)
  }

  /** The emoji a user has on a message. */
  reactionsOf(userId: string, messageId: string): string[] {
    const out: string[] = []
    for (const [emoji, who] of this.reactions.get(messageId) ?? []) if (who.has(userId)) out.push(emoji)
    return out
  }
}

export class FakeTransport implements Transport {
  roles: string[] = []
  /** Fails the next sends, to test what happens when the platform is down. */
  failSends = 0

  constructor(
    private server: FakeServer,
    private self: FakeUser,
  ) {}

  me() {
    return { id: this.self.id, name: this.self.name, roleIds: () => this.roles }
  }

  async start(handlers: TransportHandlers): Promise<void> {
    this.server.listen(this.self.id, handlers)
  }

  async stop(): Promise<void> {
    this.server.listen(this.self.id, null)
  }

  private visible(channel: ChannelInfo): boolean {
    return channel.kind !== 'dm' || channel.id.includes(this.self.id)
  }

  async listChannels(): Promise<ChannelInfo[]> {
    return [...this.server.channels.values()].filter(c => this.visible(c)).map(c => this.view(c))
  }

  private view(channel: ChannelInfo): ChannelInfo {
    return structuredClone(channel)
  }

  async members() {
    return [...this.server.users.values()].map(u => ({ id: u.id, name: u.name, bot: u.bot, status: this.server.presences.get(u.id)?.status }))
  }

  async names(ids: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const id of ids) if (this.server.users.has(id)) out[id] = this.server.users.get(id)!.name
    return out
  }

  async rolesOf(serverId: string, userId: string): Promise<string[] | null> {
    this.server.roleLookups++
    const roles = this.server.roles.get(serverId)?.get(userId)
    return roles && !this.server.users.get(userId)?.bot ? [...roles] : null
  }

  async channel(id: string): Promise<ChannelInfo | null> {
    const channel = this.server.channels.get(id)
    return channel && this.visible(channel) ? this.view(channel) : null
  }

  async history(channelId: string, query: HistoryQuery): Promise<Msg[]> {
    let all = this.server.messages.filter(m => m.channelId === channelId)
    const limit = query.limit ?? 50
    if (query.after) all = all.filter(m => idAfter(m.id, query.after!)).slice(0, limit)
    else if (query.before) all = all.filter(m => idAfter(query.before!, m.id)).slice(-limit)
    else all = all.slice(-limit)
    return structuredClone(all)
  }

  async send(channelId: string, options: SendOptions): Promise<string> {
    if (this.failSends > 0) {
      this.failSends--
      throw new Error('send failed')
    }
    // a laid-out message's images come through as its attachments, the way Discord shows them
    const images = (options.parts ?? []).flatMap(p => ('image' in p ? [p.image] : []))
    const attachments = images.map((image, i) => ({ id: `${channelId}-${i}`, name: image.name, type: 'image/png', size: image.data.length, url: `attachment://${image.name}` }))
    return this.server.post(this.self.id, channelId, options.text, { replyTo: options.replyTo, ...(attachments.length > 0 ? { attachments } : {}) }).id
  }

  async edit(_channelId: string, messageId: string, text: string, _parts?: Part[]): Promise<void> {
    this.server.editMessage(messageId, text)
  }

  async react(_channelId: string, messageId: string, emoji: string): Promise<void> {
    this.server.addReaction(this.self.id, messageId, emoji)
  }

  async unreact(_channelId: string, messageId: string, emoji: string): Promise<void> {
    this.server.removeReaction(this.self.id, messageId, emoji)
  }

  async typing(): Promise<void> {}

  async createThread(channelId: string, name: string): Promise<string> {
    const parent = this.server.channels.get(channelId)
    const id = this.server.id()
    this.server.addChannel({ id, kind: 'thread', name, parentId: channelId, parentName: parent?.name, serverId: parent?.serverId, serverName: parent?.serverName })
    return id
  }

  async createForumPost(channelId: string, title: string, text: string, tags: string[] = []): Promise<string> {
    const parent = this.server.channels.get(channelId)
    const id = this.server.id()
    this.server.addChannel({ id, kind: 'forum_post', name: title, parentId: channelId, parentName: parent?.name, serverId: parent?.serverId, serverName: parent?.serverName, tags })
    this.server.post(this.self.id, id, text)
    return id
  }

  async openDm(userId: string): Promise<string> {
    const id = `dm-${this.self.id}-${userId}`
    if (!this.server.channels.has(id)) this.server.addChannel({ id, kind: 'dm', name: 'DM', dmUserId: userId })
    return id
  }

  async setPresence(presence: Presence): Promise<void> {
    this.server.presences.set(this.self.id, presence)
  }

  async download(): Promise<string[]> {
    return []
  }

  async askPermission(userIds: string[], request: PermissionRequest): Promise<void> {
    this.server.permissionPrompts.push({ userIds, request })
  }
}
