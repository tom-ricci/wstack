/**
 * What the agent can do through the harness's tools (tools.ts): reply, mark, pass a message on,
 * react, edit, read and search a chat's history, open threads, forum posts and DMs, log a paper
 * cut. The harness (core.ts) offers each of these as its own method and hands the call on here.
 * Sending is checked against what the agent has not yet read, so it does not answer a chat that
 * has moved on without knowing.
 */

import { isLine } from './lines.ts'
import { join } from 'path'
import type { Classifier } from './classify.ts'
import { checkSendable, type Config } from '@wstack/common/config.ts'
import type { Passer } from './core.ts'
import { downloaded } from '@wstack/common/download.ts'
import { contextLine, excerpt, MESSAGE_LIMIT, place, roleWord } from '@wstack/common/format.ts'
import type { Outbox } from './outbox.ts'
import { compose } from '@wstack/common/tables.ts'
import { noteOf, textOf, type Row, type Store } from '@wstack/common/store.ts'
import type { ChannelInfo, Msg, Transport } from '@wstack/common/types.ts'
import type { SessionWatch } from './watch.ts'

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

export class Actions {
  private config: Config
  private store: Store
  private transport: Transport
  private who: Classifier
  private watch: SessionWatch
  private outbox: Outbox
  /** The names of the people and agents this agent knows, by id (kept by core.ts). */
  private roster: ReadonlyMap<string, string>
  private channelOf: (id: string) => Promise<ChannelInfo | null>
  private passer: Passer | null
  private now: () => number
  private log: (line: string) => void
  /** Messages the agent was shown when it went to send, so it is not stopped for the same ones twice. */
  private warned = new Set<string>()
  /** Messages the session is known to have read (a hosted session reports each one as it starts). */
  private readIds = new Set<string>()

  constructor(parts: {
    config: Config
    store: Store
    transport: Transport
    who: Classifier
    watch: SessionWatch
    outbox: Outbox
    roster: ReadonlyMap<string, string>
    channelOf: (id: string) => Promise<ChannelInfo | null>
    passer: Passer | null
    now: () => number
    log: (line: string) => void
  }) {
    this.config = parts.config
    this.store = parts.store
    this.transport = parts.transport
    this.who = parts.who
    this.watch = parts.watch
    this.outbox = parts.outbox
    this.roster = parts.roster
    this.channelOf = parts.channelOf
    this.passer = parts.passer
    this.now = parts.now
    this.log = parts.log
  }

  private get selfId(): string {
    return this.transport.me().id
  }

  /** A channel's name, for the mentions of channels in text the agent reads. */
  private channelName = (id: string): string | null => this.store.channel(id)?.name ?? null

  /** Whether the agent may send to a chat: a channel it listens in, or a DM with someone on the team. */
  private async allowed(chatId: string): Promise<ChannelInfo> {
    const channel = await this.channelOf(chatId)
    if (!channel) throw new Error(`chat ${chatId} is not one this agent listens in`)
    if (channel.kind === 'dm') {
      const user = channel.dmUserId ?? ''
      await this.who.checkRoles(user, false)
      if (!this.config.admins.includes(user) && !this.who.isMember(user)) {
        throw new Error('DMs are only for people on the team')
      }
    }
    return channel
  }

  /** allowed, for something that posts: not in a channel that is read-only for agents. */
  private async writable(chatId: string): Promise<void> {
    const channel = await this.allowed(chatId)
    if (!this.outbox.readOnly(channel)) return
    throw new Error(
      `agents can't post in ${place(channel)}, so nothing was sent. Say it where the work is (GitHub work: on the issue or PR itself), or in a DM to the person who needs it. Then give the message here its outcome with mark${this.passer ? ', or pass it on' : ''}.`,
    )
  }

  /**
   * Turns "@Name" into a real mention for the people and agents this agent knows, so that
   * naming someone the way one would in writing actually reaches them.
   */
  private withMentions(text: string): string {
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
    const turn = this.watch.turnStart()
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

  /**
   * Sends text to a chat. A reply to a named message settles that message; a plain message
   * settles everything open in the chat, since the agent has now spoken there.
   */
  async reply(chatId: string, text: string, replyTo?: string, files: string[] = []): Promise<string> {
    await this.writable(chatId)
    if (!text.trim() && files.length === 0) throw new Error('nothing to send')
    for (const file of files) this.sendable(file)
    // what a person sees before pressing send: anything said here since they last looked.
    // without this, two agents answering at once keep replying to a state the other has left
    const unseen = this.unseenIn(chatId)
    if (unseen.length > 0) {
      for (const row of unseen) this.warned.add(row.id)
      this.store.markShown(unseen.filter(r => r.state === 'context').map(r => r.id))
      return [
        `NOT SENT. ${unseen.length === 1 ? 'A message has' : `${unseen.length} messages have`} arrived in this chat since you last read it:`,
        ...unseen.map(r => `${contextLine(r, this.selfId, this.channelName)}  (id: ${r.id})`),
        'If what you wrote still stands, call reply again with the same text and it will be sent. If these change your answer, revise it first.',
      ].join('\n')
    }
    // a line is read by an agent, as plain text: no mentions to make, nothing to lay out or split
    const parts = isLine(chatId) ? [{ text }] : await compose(text, t => this.withMentions(t), { log: this.log })
    // a reply arrow is for pointing back past other messages. answering the latest message in a
    // chat is just talking, as people do, so it goes out plain; it still settles that message
    const latest = this.store.recent(chatId, 1)[0]
    const quote = replyTo && latest?.id !== replyTo ? replyTo : undefined
    const ids: string[] = []
    for (let i = 0; i < parts.length; i++) {
      ids.push(
        await this.outbox.send(chatId, { ...parts[i]!, replyTo: i === 0 ? quote : undefined, files: i === 0 ? files : undefined }),
      )
    }
    this.watch.active(true)
    // a reply to a named message settles that one; a plain message settles what the agent had
    // in front of it in this chat, not what arrived while it was busy and it has not read yet
    const target = replyTo ? this.store.get(replyTo) : null
    const seenBy = this.watch.turnStart()
    const settled = replyTo
      ? target?.state === 'delivered' ? [target] : []
      : this.store.open(chatId).filter(r => seenBy === null || (r.deliveredAt ?? 0) <= seenBy + 2000 || this.readIds.has(r.id))
    for (const row of settled) await this.outbox.settle(row, 'replied')
    const left = this.store.open(chatId).length
    const sent = ids.length === 1 ? `sent (id: ${ids[0]})` : `sent ${ids.length} parts (ids: ${ids.join(', ')})`
    return left > 0 ? `${sent}. ${left} other message${left === 1 ? '' : 's'} in this chat still open.` : sent
  }

  /**
   * Hands a message the router gave this agent back to the router, to go to another agent. With
   * nobody left, the sender is told nobody took it, with everyone's reasons.
   */
  async pass(chatId: string, messageId: string, reason: string, suggest?: string): Promise<string> {
    if (!this.passer) throw new Error('passing is not switched on here')
    const row = this.store.get(messageId)
    if (!row || row.channelId !== chatId) throw new Error(`no message ${messageId} in that chat`)
    if (row.state !== 'delivered') return `message ${messageId} has no open outcome, so there is nothing to pass`
    // a message named for this agent can be passed too: "not you, one of the others please"
    if (!noteOf(row).given && row.addressed !== 'you') return `message ${messageId} was not given to you by the router or addressed to you, so it cannot be passed: answer or mark it`
    return this.passOn(row, reason, suggest)
  }

  private async passOn(row: Row, reason: string, suggest?: string): Promise<string> {
    // passed once: if the router cannot be reached, the message is this agent's to answer
    this.store.setNote(row.id, {})
    const answer = await this.passer!({ message: row.id, agent: this.selfId, reason: reason.slice(0, 300), suggest, ...(row.addressed === 'you' ? { addressed: true } : {}) })
    if (!answer) return 'the router could not be reached, so the message is still yours: answer or mark it'
    this.store.resolve(row.id, 'passed', this.now())
    await this.outbox.signal(row, this.config.reactions.seen, false)
    this.watch.active(true)
    if (answer.next) return `passed to ${answer.next}`
    if (answer.stillHeld) return 'every agent has had it, and another agent still has it open, so it is left with them'
    // every agent has had it: the person who asked hears so, and why, instead of silence
    const lines = answer.reasons.map(r => `- ${r}`)
    await this.outbox.notice(row.channelId, {
      text: `(automatic) None of us took this on. What each agent said:\n${lines.join('\n')}`.slice(0, 1800),
      replyTo: row.id,
    })
    return 'every agent has passed it, so the sender has been told nobody took it, with the reasons'
  }

  /** A message the router gave this agent, left without an outcome while the agent is not working on anything, is passed on. */
  async passSilent(now: number): Promise<void> {
    const wait = this.config.timing.passAfterMs
    if (!this.passer || wait <= 0) return
    for (const row of this.store.open()) {
      if (!noteOf(row).given || now - (row.deliveredAt ?? now) < wait) continue
      if (this.watch.session(now).state === 'working') continue
      await this.passOn(row, `${this.transport.me().name} gave no answer within ${Math.round(wait / 60_000)} minutes`)
    }
  }

  /** Gives messages an outcome without a reply, so the people who sent them can see it. */
  async mark(chatId: string, outcome: 'done' | 'no_reply_needed', messageId?: string): Promise<string> {
    const rows = messageId ? [this.store.get(messageId)].filter((r): r is Row => r !== null) : this.store.open(chatId)
    const open = rows.filter(r => r.state === 'delivered')
    if (open.length === 0) return messageId ? `message ${messageId} has no open outcome to set` : 'nothing open in this chat'
    for (const row of open) await this.outbox.settle(row, outcome)
    this.watch.active(true)
    return `marked ${open.length} message${open.length === 1 ? '' : 's'} ${outcome}`
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<string> {
    await this.allowed(chatId)
    await this.transport.react(chatId, messageId, emoji)
    return 'reacted'
  }

  async editMessage(chatId: string, messageId: string, text: string): Promise<string> {
    await this.writable(chatId)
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
    await this.who.checkAuthors(messages)
    const byId = new Map(messages.map(m => [m.id, m]))
    const lines = messages.map(m => {
      const kind = this.who.kindOf(m.authorId, m.webhook, m.channelId)
      const who = kind === 'self' ? 'you' : `${m.authorName} (${roleWord(kind)})`
      if (kind === 'stranger') {
        return `[${new Date(m.createdAt).toISOString()}] (someone outside the team; text withheld)  (id: ${m.id})`
      }
      let reply = ''
      const targetIsStranger = m.replyToAuthorId ? this.who.kindOf(m.replyToAuthorId, byId.get(m.replyToId ?? '')?.webhook, m.channelId) === 'stranger' : false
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
    return rows
      .map(r => `[${new Date(r.createdAt).toISOString()}] ${place(this.store.channel(r.channelId))} ${contextLine(r, this.selfId, this.channelName).slice(6)}  (id: ${r.id}, chat: ${r.channelId})`)
      .join('\n')
  }

  /** What is open, what is waiting its turn, and where this agent listens. */
  async status(): Promise<string> {
    const now = this.now()
    const open = this.store.open()
    const lines: string[] = []
    const session = this.watch.session(now)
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
        lines.push(`  ${name} (${roleWord(this.who.kindOf(id))}${status ? ', ' + status : ''}, user id: ${id})`)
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
    await this.writable(chatId)
    const id = await this.transport.createThread(chatId, name, messageId)
    const info = await this.transport.channel(id)
    if (info) this.store.saveChannel(info)
    return `thread created (chat: ${id}). Reply there with that chat id.`
  }

  async createForumPost(chatId: string, title: string, text: string, tags: string[] = []): Promise<string> {
    await this.writable(chatId)
    // a forum post opens with plain text, so its tables are code blocks however wide they are
    const parts = (await compose(text, t => this.withMentions(t), { images: false })).map(p => p.text)
    const id = await this.transport.createForumPost(chatId, title, parts[0] ?? '', tags)
    const info = await this.transport.channel(id)
    if (info) this.store.saveChannel(info)
    for (const part of parts.slice(1)) await this.outbox.send(id, { text: part })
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
      for (const part of await compose(`**+1 from ${me}**\n${body}`, t => this.withMentions(t), { log: this.log })) await this.outbox.send(found.id, part)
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
    await this.who.checkRoles(userId, false)
    if (!this.config.admins.includes(userId) && !this.who.isMember(userId)) {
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
    return downloaded(paths)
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
}
