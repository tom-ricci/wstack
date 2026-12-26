/**
 * The Discord side: one bot, connected through discord.js, turned into the Transport the core
 * works with. All the Discord-specific knowledge is here and nowhere else.
 */

import {
  ActionRowBuilder, ActivityType, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChannelType, Client, ContainerBuilder,
  FileBuilder, GatewayIntentBits, GuildPremiumTier, LabelBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, MessageReferenceType, ModalBuilder, Partials, RadioGroupBuilder,
  RadioGroupOptionBuilder, RESTJSONErrorCodes, Routes, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
  type Attachment, type Channel, type Interaction, type Message, type PartialMessage,
} from 'discord.js'
import { saveAll } from '@wstack/common/download.ts'
import { statSync } from 'fs'
import { basename, extname } from 'path'
import type {
  ChannelInfo, Part, HistoryQuery, Msg, PermissionRequest, Presence, SendOptions, Transport, TransportHandlers,
} from '@wstack/common/types.ts'

const MB = 1024 * 1024

/**
 * The largest file a bot may send: 20 MB, and more in a server boosted to level 2 or 3
 * (https://docs.discord.com/developers/reference#uploading-files). A DM has no server. Sending
 * only: a download takes whatever Discord let the sender attach.
 */
export function uploadLimit(server?: { premiumTier: number } | null): number {
  if (server?.premiumTier === GuildPremiumTier.Tier3) return 100 * MB
  if (server?.premiumTier === GuildPremiumTier.Tier2) return 50 * MB
  return 20 * MB
}

/** Says which file is over the limit, by how much, and what the limit is there. */
export function checkUpload(files: { name: string; size: number }[], limit: number): void {
  const over = files.find(f => f.size > limit)
  if (over) throw new Error(`file too large: ${over.name} is ${Math.ceil((over.size / MB) * 10) / 10} MB, and Discord takes at most ${limit / MB} MB (${limit} bytes) a file here`)
}

export type DiscordOptions = {
  token: string
  /** Server ids: every channel the bot can see there is listened in. */
  servers: string[]
  /** Channel ids listened in, with their threads and forum posts. */
  channels: string[]
  intents?: { members: boolean; presence: boolean }
  log?: (line: string) => void
  /** The bot was added to a server (bot-setup.ts: the office bot gives it the agents' role). */
  onServerJoin?: (serverId: string) => void
}

const IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

/**
 * A Components V2 message's text, which Discord leaves out of content: its text displays in
 * order, and its images and files as [Image: alt] and [File: name].
 */
export function componentText(components: unknown[]): string {
  const out: string[] = []
  const walk = (list: unknown[]) => {
    for (const raw of list) {
      const c = raw as { type?: number; content?: string; components?: unknown[]; accessory?: unknown; items?: { description?: string | null; media?: { url?: string } }[]; file?: { url?: string } }
      if (c.type === 10 && c.content) out.push(c.content)
      if (c.type === 12) for (const item of c.items ?? []) out.push(`[Image${item.description ? `: ${item.description}` : `: ${(item.media?.url ?? '').replace(/^attachment:\/\//, '')}`}]`)
      if (c.type === 13) out.push(`[File: ${(c.file?.url ?? '').replace(/^attachment:\/\//, '')}]`)
      if (c.components) walk(c.components)
      if (c.accessory) walk([c.accessory])
    }
  }
  walk(components)
  return out.join('\n')
}

/**
 * Text and images in order, as a Components V2 message: Discord shows a plain message's
 * attachments under all of its text. Files the agent attached go last.
 */
export function laidOut(parts: Part[], files: string[] = []) {
  const components: (TextDisplayBuilder | MediaGalleryBuilder | FileBuilder)[] = []
  const attachments: AttachmentBuilder[] = []
  let gallery: MediaGalleryBuilder | null = null
  for (const part of parts) {
    if ('text' in part) {
      gallery = null
      components.push(new TextDisplayBuilder().setContent(part.text))
      continue
    }
    attachments.push(new AttachmentBuilder(Buffer.from(part.image.data), { name: part.image.name }))
    const item = new MediaGalleryItemBuilder().setURL(`attachment://${part.image.name}`).setDescription(part.image.alt)
    if (gallery) gallery.addItems(item)
    else components.push((gallery = new MediaGalleryBuilder().addItems(item)))
  }
  const images = files.filter(f => IMAGE_TYPES.has(extname(f).toLowerCase()))
  if (images.length > 0) {
    components.push(new MediaGalleryBuilder().addItems(...images.map(f => new MediaGalleryItemBuilder().setURL(`attachment://${basename(f)}`))))
  }
  for (const f of files.filter(f => !images.includes(f))) components.push(new FileBuilder().setURL(`attachment://${basename(f)}`))
  for (const f of files) attachments.push(new AttachmentBuilder(f, { name: basename(f) }))
  return { components, files: attachments, flags: MessageFlags.IsComponentsV2 as const }
}

function bySnowflake(a: { id: string }, b: { id: string }): number {
  const x = BigInt(a.id)
  const y = BigInt(b.id)
  return x < y ? -1 : x > y ? 1 : 0
}

/** "<:name:id>" as Discord's reaction routes want it; plain emoji as they are. */
function reactionKey(emoji: string): string {
  const custom = /^<a?:(\w+):(\d+)>$/.exec(emoji)
  return encodeURIComponent(custom ? `${custom[1]}:${custom[2]}` : emoji)
}

/**
 * A message's files, and those of any message it forwards: a forwarded screenshot comes as the
 * forward's snapshot, not as a file of the message itself.
 */
export function filesOf(message: Pick<Message, 'attachments' | 'messageSnapshots'>): Attachment[] {
  return [...message.attachments.values(), ...[...(message.messageSnapshots?.values() ?? [])].flatMap(s => [...s.attachments.values()])]
}

export class DiscordTransport implements Transport {
  private client: Client
  private handlers: TransportHandlers | null = null
  private log: (line: string) => void
  private pendingPermissions = new Map<string, PermissionRequest>()
  private permissionUsers = new Set<string>()

  constructor(private options: DiscordOptions) {
    this.log = options.log ?? (() => {})
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.DirectMessageReactions,
        // privileged: each must be turned on for the bot in the developer portal first
        ...(options.intents?.members ? [GatewayIntentBits.GuildMembers] : []),
        ...(options.intents?.presence ? [GatewayIntentBits.GuildPresences] : []),
      ],
      // DMs, and messages and reactions older than this process, arrive as partials
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    })
  }

  me() {
    const user = this.client.user
    return {
      id: user?.id ?? '',
      name: user?.username ?? '',
      roleIds: (serverId: string) => [...(this.client.guilds.cache.get(serverId)?.members.me?.roles.cache.keys() ?? [])],
    }
  }

  // ---------------------------------------------------------------- which chats

  private listensIn(channel: Channel): boolean {
    if (channel.type === ChannelType.DM) return true
    if (channel.isDMBased()) return false
    const key = channel.isThread() ? (channel.parentId ?? channel.id) : channel.id
    return this.options.channels.includes(key) || this.options.servers.includes(channel.guildId)
  }

  private info(channel: Channel): ChannelInfo {
    if (channel.type === ChannelType.DM) {
      return { id: channel.id, kind: 'dm', name: 'DM', dmUserId: channel.recipientId }
    }
    if (channel.isDMBased()) return { id: channel.id, kind: 'other', name: 'group DM' }
    const server = { serverId: channel.guildId, serverName: channel.guild.name }
    if (channel.isThread()) {
      const parent = channel.parent
      return {
        id: channel.id,
        kind: parent?.type === ChannelType.GuildForum || parent?.type === ChannelType.GuildMedia ? 'forum_post' : 'thread',
        name: channel.name,
        parentId: channel.parentId ?? undefined,
        parentName: parent?.name,
        tags: parent && 'availableTags' in parent ? channel.appliedTags.map(id => parent.availableTags.find(t => t.id === id)?.name ?? id) : undefined,
        ...server,
      }
    }
    const text = channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement
    const forum = channel.type === ChannelType.GuildForum || channel.type === ChannelType.GuildMedia
    const tags = 'availableTags' in channel ? channel.availableTags.map(t => t.name) : undefined
    return { id: channel.id, kind: text ? 'text' : forum ? 'forum' : 'other', name: channel.name, tags, ...server }
  }

  async listChannels(): Promise<ChannelInfo[]> {
    const out = new Map<string, ChannelInfo>()
    const guilds = new Set<string>(this.options.servers)
    for (const id of this.options.channels) {
      try {
        const channel = await this.client.channels.fetch(id)
        if (!channel || channel.isDMBased()) continue
        guilds.add(channel.guildId)
        const info = this.info(channel)
        if (info.kind === 'text' || info.kind === 'forum') out.set(id, info)
      } catch (e) {
        this.log(`channel ${id} is not reachable: ${e}`)
      }
    }
    for (const guildId of guilds) {
      try {
        const guild = await this.client.guilds.fetch(guildId)
        if (this.options.servers.includes(guildId)) {
          for (const channel of (await guild.channels.fetch()).values()) {
            if (!channel || !channel.viewable) continue
            const info = this.info(channel)
            if (info.kind === 'text' || info.kind === 'forum') out.set(channel.id, info)
          }
        }
        // threads and forum posts are channels of their own
        for (const thread of (await guild.channels.fetchActiveThreads()).threads.values()) {
          if (this.listensIn(thread)) out.set(thread.id, this.info(thread))
        }
      } catch (e) {
        this.log(`server ${guildId} is not reachable: ${e}`)
      }
    }
    return [...out.values()]
  }

  async members(): Promise<{ id: string; name: string; bot: boolean; status?: string }[]> {
    if (!this.options.intents?.members) return []
    const out = new Map<string, { id: string; name: string; bot: boolean; status?: string }>()
    for (const guild of this.client.guilds.cache.values()) {
      try {
        const members = await guild.members.fetch({ withPresences: this.options.intents.presence })
        for (const m of members.values()) {
          out.set(m.id, { id: m.id, name: m.displayName, bot: m.user.bot, status: this.options.intents.presence ? (m.presence?.status ?? 'offline') : undefined })
        }
      } catch (e) {
        this.log(`could not list the members of ${guild.id}: ${e}`)
      }
    }
    return [...out.values()]
  }

  async names(ids: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const id of ids) {
      try {
        const user = await this.client.users.fetch(id)
        let name = user.globalName ?? user.username
        for (const guild of this.client.guilds.cache.values()) {
          const member = guild.members.cache.get(id)
          if (member) name = member.displayName
        }
        out[id] = name
      } catch {}
    }
    return out
  }

  async rolesOf(serverId: string, userId: string): Promise<string[] | null> {
    const guild = await this.client.guilds.fetch(serverId)
    try {
      // force: a cached member keeps the roles it had, and without the Server Members intent no
      // update reaches the cache when a role is taken away
      const member = await guild.members.fetch({ user: userId, force: true })
      // a bot is never on the team by role
      return member.user.bot ? null : [...member.roles.cache.keys()]
    } catch (e) {
      const code = (e as { code?: unknown }).code
      if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return null
      throw e
    }
  }

  async channel(id: string): Promise<ChannelInfo | null> {
    try {
      const channel = await this.client.channels.fetch(id)
      return channel && this.listensIn(channel) ? this.info(channel) : null
    } catch {
      return null
    }
  }

  private async textChannel(id: string) {
    const channel = await this.client.channels.fetch(id)
    if (!channel || !channel.isTextBased() || !('send' in channel)) throw new Error(`chat ${id} cannot hold messages`)
    return channel
  }

  // ---------------------------------------------------------------- messages in

  private toMsg(message: Message): Msg {
    const nameOf = (id: string, fallback: string) => message.guild?.members.cache.get(id)?.displayName ?? fallback
    const author = message.author
    const mentions = [...message.mentions.users.values()].map(u => ({
      id: u.id,
      name: nameOf(u.id, u.globalName ?? u.username),
      bot: u.bot,
    }))
    const extras: string[] = []
    for (const snapshot of message.messageSnapshots?.values() ?? []) {
      const files = snapshot.attachments.size
      const note = files > 0 ? ` (with ${files} file${files === 1 ? '' : 's'}, listed with this message's own)` : ''
      if (snapshot.content || note) extras.push(`[Forwarded message]${note} ${snapshot.content}`.trimEnd())
      for (const embed of snapshot.embeds) {
        const text = [embed.title, embed.description].filter(Boolean).join(': ')
        if (text && !snapshot.content.includes(text)) extras.push(`[Forwarded embed] ${text}`)
      }
    }
    for (const embed of message.embeds) {
      const text = [embed.title, embed.description].filter(Boolean).join(': ')
      if (text && !message.content.includes(text)) extras.push(`[Embed] ${text}`)
    }
    if (message.poll) extras.push(`[Poll] ${message.poll.question.text ?? ''}: ${[...message.poll.answers.values()].map(a => a.text).join(' / ')}`)
    for (const sticker of message.stickers.values()) extras.push(`[Sticker] ${sticker.name}`)

    // a forward also carries a reference, but it is not a reply to anyone
    const isReply = message.reference?.type === undefined || message.reference.type === MessageReferenceType.Default
    const replyToId = (isReply && message.reference?.messageId) || undefined
    // the cache can hold a bare stub of the message (a reaction to an old one leaves one), without an author
    const cached = replyToId ? message.channel.messages.cache.get(replyToId) : undefined
    const target = cached && !cached.partial ? cached : undefined
    const replied = message.mentions.repliedUser
    return {
      id: message.id,
      channelId: message.channelId,
      authorId: author.id,
      authorName: message.member?.displayName ?? author.globalName ?? author.username,
      authorIsBot: author.bot,
      // a reply to a slash command comes through the app's webhook too: that is the app speaking
      webhook: message.webhookId !== null && message.webhookId !== message.applicationId,
      content: message.content || (message.flags.has(MessageFlags.IsComponentsV2) ? componentText(message.components.map(c => c.toJSON())) : ''),
      createdAt: message.createdTimestamp,
      editedAt: message.editedTimestamp ?? undefined,
      replyToId,
      replyToAuthorId: target?.author.id ?? replied?.id,
      replyToAuthorName: target ? (target.member?.displayName ?? target.author.globalName ?? target.author.username) : replied ? nameOf(replied.id, replied.globalName ?? replied.username) : undefined,
      replyToText: target?.content,
      mentions,
      mentionRoleIds: [...message.mentions.roles.keys()],
      mentionEveryone: message.mentions.everyone,
      attachments: filesOf(message).map(a => ({
        id: a.id,
        name: (a.name ?? a.id).replace(/[\[\]\r\n;]/g, '_'),
        type: a.contentType ?? 'unknown',
        size: a.size,
        url: a.url,
      })),
      extra: extras.length > 0 ? extras.join('\n') : undefined,
      reactions: message.reactions.cache.size > 0 ? [...message.reactions.cache.values()].map(r => ({ emoji: r.emoji.name ?? '?', count: r.count })) : undefined,
      pinned: message.pinned || undefined,
      system: message.system || undefined,
    }
  }

  private async whole(message: Message | PartialMessage): Promise<Message | null> {
    try {
      return message.partial ? await message.fetch() : message
    } catch {
      return null
    }
  }

  async start(handlers: TransportHandlers): Promise<void> {
    this.handlers = handlers
    const client = this.client
    client.on('error', e => this.log(`discord client error: ${e}`))

    client.on('messageCreate', message => {
      if (!this.listensIn(message.channel)) return
      try {
        handlers.onMessage(this.toMsg(message))
      } catch (e) {
        this.log(`message ${message.id} could not be read: ${e}`)
      }
    })
    client.on('messageUpdate', (_old, updated) => {
      void (async () => {
        const message = await this.whole(updated)
        // an update without an edit time is Discord filling in an embed, not a person editing
        if (!message || !message.editedTimestamp || !this.listensIn(message.channel)) return
        handlers.onEdit(this.toMsg(message))
      })()
    })
    client.on('messageDelete', message => {
      handlers.onDelete(message.channelId, message.id)
    })
    client.on('messageReactionAdd', (reaction, user) => {
      void (async () => {
        try {
          if (user.id === client.user?.id) return
          const full = user.partial ? await user.fetch() : user
          const channel = await client.channels.fetch(reaction.message.channelId)
          if (!channel || !this.listensIn(channel)) return
          const member = 'guild' in channel ? channel.guild.members.cache.get(full.id) : undefined
          handlers.onReaction({
            channelId: reaction.message.channelId,
            messageId: reaction.message.id,
            userId: full.id,
            userName: member?.displayName ?? full.globalName ?? full.username,
            userIsBot: full.bot,
            emoji: reaction.emoji.id ? `<:${reaction.emoji.name}:${reaction.emoji.id}>` : (reaction.emoji.name ?? '?'),
          })
        } catch (e) {
          this.log(`reaction event failed: ${e}`)
        }
      })()
    })
    client.on('interactionCreate', interaction => void this.onInteraction(interaction))
    client.on('guildCreate', guild => this.options.onServerJoin?.(guild.id))
    // a shard becoming ready again after the first time is a new session, not a resumed one:
    // nothing is replayed, so whatever was said in between has to be fetched
    let readyBefore = false
    client.on('shardReady', () => {
      if (readyBefore) handlers.onReconnect?.()
      readyBefore = true
    })

    const ready = new Promise<void>(resolve => client.once('clientReady', () => resolve()))
    await client.login(this.options.token)
    await ready
    this.log(`connected as ${client.user?.tag}`)
  }

  async stop(): Promise<void> {
    await this.client.destroy()
  }

  async history(channelId: string, query: HistoryQuery): Promise<Msg[]> {
    const channel = await this.textChannel(channelId)
    const limit = Math.max(1, Math.min(query.limit ?? 50, 100))
    const fetched = await channel.messages.fetch({
      limit,
      ...(query.after ? { after: query.after } : query.before ? { before: query.before } : query.around ? { around: query.around } : {}),
    })
    const out: Msg[] = []
    for (const message of [...fetched.values()].sort(bySnowflake)) {
      try {
        out.push(this.toMsg(message))
      } catch (e) {
        this.log(`message ${message.id} could not be read: ${e}`)
      }
    }
    return out
  }

  // ---------------------------------------------------------------- messages out

  async send(channelId: string, options: SendOptions): Promise<string> {
    const channel = await this.textChannel(channelId)
    const files = options.files ?? []
    if (files.length > 10) throw new Error('Discord allows at most 10 attachments per message')
    checkUpload(files.map(f => ({ name: basename(f), size: statSync(f).size })), uploadLimit('guild' in channel ? channel.guild : null))
    const reply = options.replyTo ? { reply: { messageReference: options.replyTo, failIfNotExists: false } } : {}
    if (options.parts?.some(p => 'image' in p)) {
      const sent = await channel.send({ ...laidOut(options.parts, files), ...reply })
      return sent.id
    }
    const sent = await channel.send({
      content: options.text,
      ...(files.length > 0 ? { files } : {}),
      ...reply,
    })
    return sent.id
  }

  async edit(channelId: string, messageId: string, text: string, parts?: Part[]): Promise<void> {
    const channel = await this.textChannel(channelId)
    const message = await channel.messages.fetch(messageId)
    const v2 = message.flags.has(MessageFlags.IsComponentsV2)
    // a message can become Components V2 by an edit but never go back, so once it is, text goes in a text display
    if (v2 || parts?.some(p => 'image' in p)) {
      const laid = laidOut(parts ?? [{ text }])
      await message.edit({ content: v2 ? undefined : '', components: laid.components, files: laid.files, attachments: [], flags: laid.flags })
      return
    }
    await message.edit(text)
  }

  async react(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.client.rest.put(Routes.channelMessageOwnReaction(channelId, messageId, reactionKey(emoji)))
  }

  async unreact(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.client.rest.delete(Routes.channelMessageOwnReaction(channelId, messageId, reactionKey(emoji)))
  }

  async typing(channelId: string): Promise<void> {
    const channel = await this.textChannel(channelId)
    if ('sendTyping' in channel) await channel.sendTyping()
  }

  async createThread(channelId: string, name: string, messageId?: string): Promise<string> {
    const channel = await this.client.channels.fetch(channelId)
    if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) {
      throw new Error('threads need a server text or announcement channel; for a forum, create a forum post')
    }
    try {
      return (await channel.threads.create({ name, startMessage: messageId })).id
    } catch (e) {
      // 160004: the message already has a thread, which shares the message's id
      if ((e as { code?: unknown }).code === 160004 && messageId) return messageId
      throw e
    }
  }

  async createForumPost(channelId: string, title: string, text: string, tags: string[]): Promise<string> {
    const channel = await this.client.channels.fetch(channelId)
    if (!channel || (channel.type !== ChannelType.GuildForum && channel.type !== ChannelType.GuildMedia)) {
      throw new Error('that chat is not a forum')
    }
    const applied: string[] = []
    for (const tag of tags) {
      const found = channel.availableTags.find(t => t.name.toLowerCase() === tag.toLowerCase())
      if (!found) throw new Error(`the forum has no tag "${tag}" (it has: ${channel.availableTags.map(t => t.name).join(', ') || 'none'})`)
      applied.push(found.id)
    }
    const post = await channel.threads.create({ name: title, message: { content: text }, appliedTags: applied })
    return post.id
  }

  async openDm(userId: string): Promise<string> {
    const user = await this.client.users.fetch(userId)
    return (await user.createDM()).id
  }

  async setPresence(presence: Presence): Promise<void> {
    this.client.user?.setPresence({
      status: presence.status,
      activities: [{ type: ActivityType.Custom, name: 'Custom Status', state: presence.text }],
    })
  }

  async download(channelId: string, messageId: string, dir: string): Promise<string[]> {
    const channel = await this.textChannel(channelId)
    const message = await channel.messages.fetch(messageId)
    return saveAll(filesOf(message).map(a => ({ id: a.id, name: a.name ?? a.id, url: a.url })), dir)
  }

  // ---------------------------------------------------------------- permission prompts

  /** The admin's most common answer, as one button: deny, and ask for the command in simpler parts. */
  static readonly SPLIT_NOTE =
    "I am not reading this command and I don't know why it failed the classifier. Please split it up into simpler sections. If any of those commands fail the classifier, I will look at them and make a judgement then."

  /**
   * A permission prompt as one card: what tool, why, and exactly what it would run, with the
   * buttons underneath. Once answered, the same card shows the answer and who gave it.
   */
  private permissionCard(request: PermissionRequest, answer?: { allow: boolean; by: string; note?: string }) {
    let input: Record<string, unknown> | null = null
    try {
      input = JSON.parse(request.inputPreview) as Record<string, unknown>
    } catch {}
    const fence = (text: string, language: string) => '```' + language + '\n' + text.replaceAll('```', 'ʼʼʼ').slice(0, 1500) + '\n```'
    // a shell command reads best as the command itself; anything else as its JSON
    const body =
      input && typeof input.command === 'string'
        ? fence(input.command, 'bash')
        : fence(input ? JSON.stringify(input, null, 2) : request.inputPreview, input ? 'json' : '')
    const why = (input && typeof input.description === 'string' ? input.description : request.description).slice(0, 500)
    const card = new ContainerBuilder().setAccentColor(answer ? (answer.allow ? 0x3ba55d : 0xed4245) : 0xf0b232)
    card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`### 🔐 Permission: ${request.toolName}\n${why}`))
    card.addTextDisplayComponents(new TextDisplayBuilder().setContent(body))
    if (request.retries) card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# Flagged again after ${request.retries} ${request.retries === 1 ? 'try' : 'tries'} at a simpler form`))
    if (answer) {
      const note = answer.note ? `\n> ${answer.note.slice(0, 900).replaceAll('\n', '\n> ')}` : ''
      card.addTextDisplayComponents(new TextDisplayBuilder().setContent(`${answer.allow ? '✅ Allowed' : '❌ Denied'} by ${answer.by}${note}`))
    } else {
      card.addActionRowComponents(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`perm:allow:${request.requestId}`).setLabel('Allow').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`perm:deny:${request.requestId}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`perm:split:${request.requestId}`).setLabel('Deny: too complex').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`perm:note:${request.requestId}`).setLabel('Answer with a note…').setStyle(ButtonStyle.Secondary),
        ),
      )
    }
    return card
  }

  async askPermission(userIds: string[], request: PermissionRequest): Promise<void> {
    this.pendingPermissions.set(request.requestId, request)
    for (const userId of userIds) {
      this.permissionUsers.add(userId)
      try {
        const user = await this.client.users.fetch(userId)
        await user.send({ components: [this.permissionCard(request)], flags: MessageFlags.IsComponentsV2 })
      } catch (e) {
        this.log(`permission prompt to ${userId} failed: ${e}`)
      }
    }
  }

  private async onInteraction(interaction: Interaction): Promise<void> {
    if (!interaction.isButton() && !interaction.isModalSubmit()) return
    const match = /^perm:(allow|deny|split|note|noted):([a-km-z]{5})$/.exec(interaction.customId)
    if (!match) return
    if (!this.permissionUsers.has(interaction.user.id)) {
      await interaction.reply({ content: 'Not authorized.', ephemeral: true }).catch(() => {})
      return
    }
    const [, behavior, requestId] = match as unknown as [string, string, string]
    const request = this.pendingPermissions.get(requestId)
    if (!request) {
      await interaction.reply({ content: 'This request is no longer waiting.', ephemeral: true }).catch(() => {})
      return
    }

    // "Answer with a note": a form with the decision as a choice and a note for the agent
    if (interaction.isButton() && behavior === 'note') {
      const form = new ModalBuilder().setCustomId(`perm:noted:${requestId}`).setTitle(`Permission: ${request.toolName}`.slice(0, 45))
      form.addLabelComponents(
        new LabelBuilder().setLabel('Decision').setRadioGroupComponent(
          new RadioGroupBuilder()
            .setCustomId('decision')
            .setRequired(true)
            .addOptions(
              new RadioGroupOptionBuilder().setLabel('Deny').setValue('deny').setDescription('The agent does not run it').setDefault(true),
              new RadioGroupOptionBuilder().setLabel('Allow').setValue('allow').setDescription('The agent runs it as shown'),
            ),
        ),
        new LabelBuilder()
          .setLabel('Note for the agent')
          .setDescription('What it should do instead, or what to watch out for')
          .setTextInputComponent(new TextInputBuilder().setCustomId('note').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)),
      )
      await interaction.showModal(form).catch(e => this.log(`could not open the permission form: ${e}`))
      return
    }

    let allow = behavior === 'allow'
    let note = behavior === 'split' ? DiscordTransport.SPLIT_NOTE : undefined
    if (interaction.isModalSubmit()) {
      // only the exact value of the "Allow" choice allows; anything else, or nothing, denies
      allow = interaction.fields.getRadioGroup('decision') === 'allow'
      note = interaction.fields.getTextInputValue('note')
    }
    this.pendingPermissions.delete(requestId)
    const by = interaction.user.globalName ?? interaction.user.username
    this.handlers?.onPermissionAnswer(requestId, allow, interaction.user.id, note, by)
    const card = { components: [this.permissionCard(request, { allow, by, note })], flags: MessageFlags.IsComponentsV2 as const }
    const failed = (e: unknown) => this.log(`could not update the permission card: ${e}`)
    if (interaction.isButton()) await interaction.update(card).catch(failed)
    else if (interaction.isFromMessage()) await interaction.update(card).catch(failed)
    else await interaction.reply({ content: 'Recorded.', ephemeral: true }).catch(failed)
  }
}
