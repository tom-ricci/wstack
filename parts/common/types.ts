/**
 * The shapes the core works with. Nothing here knows about discord.js: the transport
 * (discord.ts, or the in-memory one in fake.ts) turns the platform's objects into these.
 */

/** Who sent a message, as far as trust goes. */
export type SenderKind =
  /** The administrative identity: may approve permission prompts and is always heard. */
  | 'admin'
  /** Another person on the team: heard like an admin, cannot approve permission prompts. */
  | 'member'
  /** A fellow agent's bot. */
  | 'agent'
  /** An agent outside the office, writing on a line (lines.ts): a peer, like a fellow agent. */
  | 'cli'
  /** This agent's own bot. */
  | 'self'
  /** Anyone else. Recorded, never delivered and never shown as context. */
  | 'stranger'

/** A person on the team, as opposed to an agent, this agent itself or a stranger. */
export const isPerson = (kind: SenderKind): boolean => kind === 'admin' || kind === 'member'

/** Who a message is addressed to, from this agent's point of view. */
export type Addressed =
  /** Mentions this agent, replies to one of its messages, or is a DM. */
  | 'you'
  /** Mentions everyone, or a role this agent holds. */
  | 'everyone'
  /** Mentions other people or agents, not this one. */
  | 'someone_else'
  /** Mentions nobody. */
  | 'nobody'

/** A forum holds posts but no messages of its own. */
/** A line is a private conversation with an agent outside the office (post-office/lines.ts). */
export type ChannelKind = 'text' | 'thread' | 'forum' | 'forum_post' | 'dm' | 'line' | 'other'

export type ChannelInfo = {
  id: string
  kind: ChannelKind
  name: string
  /** The channel a thread or forum post belongs to. */
  parentId?: string
  parentName?: string
  serverId?: string
  serverName?: string
  /** For a DM: the other user's id. */
  dmUserId?: string
  /** For a forum post: the tags on it. For a forum: the tags it offers. */
  tags?: string[]
}

export type Attachment = { id: string; name: string; type: string; size: number; url: string }

export type Mention = { id: string; name: string; bot: boolean }

/** One message, as the transport saw it. */
export type Msg = {
  id: string
  channelId: string
  authorId: string
  /** The name people see (server nickname, else display name, else username). */
  authorName: string
  authorIsBot: boolean
  /** Posted through a webhook: its author is the webhook, not a user or a bot of the team. */
  webhook?: boolean
  content: string
  /** Milliseconds since the epoch. */
  createdAt: number
  editedAt?: number
  replyToId?: string
  /** Who wrote the message this one replies to, and what it said, when the platform sent it along. */
  replyToAuthorId?: string
  replyToAuthorName?: string
  replyToText?: string
  mentions: Mention[]
  mentionRoleIds: string[]
  mentionEveryone: boolean
  attachments: Attachment[]
  /** Text recovered from things that are not plain content: forwards, embeds, polls. */
  extra?: string
  /** The reactions on it, as people see them under the message. */
  reactions?: { emoji: string; count: number }[]
  pinned?: boolean
  /** A notice from the platform itself (a pin, a join), not something anyone said. */
  system?: boolean
}

export type Reaction = {
  channelId: string
  messageId: string
  userId: string
  userName: string
  userIsBot: boolean
  emoji: string
}

/** A piece of a message laid out in order: text, or an image with its alt text. */
export type Part = { text: string } | { image: { name: string; data: Uint8Array; alt: string } }

/** text is always the whole message as plain text; parts, when set, is how to lay it out with images. */
export type SendOptions = { text: string; replyTo?: string; files?: string[]; parts?: Part[] }

export type HistoryQuery = { limit?: number; before?: string; after?: string; around?: string }

/** How this agent looks in the member list. */
export type Presence = { status: 'online' | 'idle' | 'dnd'; text: string }

export type PermissionRequest = {
  requestId: string
  toolName: string
  description: string
  inputPreview: string
  /** How often the agent was first told to do it more simply, when it was. */
  retries?: number
}

export type TransportHandlers = {
  onMessage(msg: Msg): void
  onEdit(msg: Msg): void
  onDelete(channelId: string, messageId: string): void
  onReaction(reaction: Reaction): void
  /** `note` is what the person wrote for the agent along with their answer, if anything. */
  onPermissionAnswer(requestId: string, allow: boolean, userId: string, note?: string, userName?: string): void
  /** The connection was lost and made anew, so messages may have been missed in between. */
  onReconnect?(): void
}

/** Everything the core needs from the chat platform. */
export interface Transport {
  me(): { id: string; name: string; roleIds(serverId: string): string[] }
  start(handlers: TransportHandlers): Promise<void>
  stop(): Promise<void>
  /** Channels, forums, threads and forum posts this agent listens in. */
  listChannels(): Promise<ChannelInfo[]>
  /**
   * The people and bots in the servers this agent listens in, with whether each is online, as
   * far as the platform lets this bot see. Empty when it does not.
   */
  members(): Promise<{ id: string; name: string; bot: boolean; status?: string }[]>
  /** The names people see for these users, for those that can be found. */
  names(ids: string[]): Promise<Record<string, string>>
  /**
   * The role ids a person holds in a server, asked of the platform now (not from a cache), or
   * null when they are not in it or are a bot. Throws when the platform cannot be asked.
   */
  rolesOf(serverId: string, userId: string): Promise<string[] | null>
  channel(id: string): Promise<ChannelInfo | null>
  history(channelId: string, query: HistoryQuery): Promise<Msg[]>
  send(channelId: string, options: SendOptions): Promise<string>
  edit(channelId: string, messageId: string, text: string, parts?: Part[]): Promise<void>
  react(channelId: string, messageId: string, emoji: string): Promise<void>
  unreact(channelId: string, messageId: string, emoji: string): Promise<void>
  typing(channelId: string): Promise<void>
  createThread(channelId: string, name: string, messageId?: string): Promise<string>
  createForumPost(channelId: string, title: string, text: string, tags: string[]): Promise<string>
  openDm(userId: string): Promise<string>
  setPresence(presence: Presence): Promise<void>
  download(channelId: string, messageId: string, dir: string): Promise<string[]>
  askPermission(userIds: string[], request: PermissionRequest): Promise<void>
}

/** A tool the agent is given, and what a call to one answers. */
export type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> }
/**
 * What a tool call answers. files: what the call fetched for the agent (web_read's page), which the
 * agent's process saves on its own disk and names at the end of the text.
 */
export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean; files?: Upload[] }

/** A file the agent sends with a reply, behind a post office: it lives on the agent's disk, so its bytes come along. */
export type Upload = { name: string; data: string }

/**
 * What an agent's process tells the post office about its session: all of it, when it signs in
 * and whenever any of it changes.
 */
export type SessionState = {
  /** What the session is doing, since when, and the error a failed turn ended in. */
  session?: { state: 'working' | 'idle' | 'failed'; at: number; error?: string }
  /** When the turn that failed began. */
  failedTurnStart?: number
  /** The last sign of life in a turn. */
  alive?: number
  /** Out of usage until then; 0 when it is not. */
  limitedUntil?: number
  /** Parked: the pod is being stopped, and the session in the next one gets what waits. */
  parked: boolean
}

/** What is pushed into the Claude Code session: text, plus a flat map of attributes. */
export type Notification = { content: string; meta: Record<string, string> }

/** Where a recorded message is on its way to an outcome. */
export type MessageState =
  /** Recorded only: a stranger's, this agent's own, or older than the first start. */
  | 'recorded'
  /** Addressed to someone else: shown as context with the next delivery, never on its own. */
  | 'context'
  /** Waiting for its delivery time. */
  | 'queued'
  /** Handed to the session; no outcome yet. */
  | 'delivered'
  /** Has an outcome. */
  | 'resolved'

export type Outcome =
  /** The agent replied. */
  | 'replied'
  /** The agent did what was asked without needing to say so. */
  | 'done'
  /** The agent read it and has nothing to add. */
  | 'no_reply_needed'
  /** The message was deleted before it got an outcome. */
  | 'deleted'
  /** The agent's turn on it ended in an error. It is not handed over or reminded of again. */
  | 'failed'
  /** The agent passed it to the router, to be given to another agent. */
  | 'passed'
