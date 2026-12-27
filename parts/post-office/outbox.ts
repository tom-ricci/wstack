/**
 * What goes out to a chat on the agent's behalf: the messages the harness sends for it, and the
 * reactions on people's messages that show them where each one is. It remembers which messages
 * it sent, so the harness (core.ts) can tell them from ones the agent sent by some other route.
 */

import type { Config } from '@wstack/common/config.ts'
import { place } from '@wstack/common/format.ts'
import type { Row, Store } from '@wstack/common/store.ts'
import type { ChannelInfo, Outcome, SendOptions, Transport } from '@wstack/common/types.ts'

export class Outbox {
  private sending = 0
  private sentIds = new Set<string>()

  constructor(
    private config: Config,
    private store: Store,
    private transport: Transport,
    private now: () => number,
    private log: (line: string) => void,
  ) {}

  /** Whether a send is under way. */
  get busy(): boolean {
    return this.sending > 0
  }

  /** Whether this message was sent from here, or may have been: a send is under way. */
  sentHere(id: string): boolean {
    return this.sending > 0 || this.sentIds.has(id)
  }

  /** Sends through the transport, remembering the message as this agent's own tool-sent one. */
  async send(chatId: string, options: SendOptions): Promise<string> {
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

  /** Whether agents can't post in a channel (Config.readOnly), itself or as a thread of one they can't. */
  readOnly(channel: ChannelInfo | null): boolean {
    return channel !== null && [channel.id, channel.parentId].some(id => id !== undefined && this.config.readOnly.includes(id))
  }

  /**
   * Something the harness says about a message, in the chat it was said in. Where agents can't
   * post, the admins hear it in a DM instead, with a link: it is about work nobody is doing.
   */
  async notice(chatId: string, options: SendOptions, about = options.replyTo): Promise<void> {
    const channel = this.store.channel(chatId)
    if (!this.readOnly(channel)) {
      await this.send(chatId, options)
      return
    }
    const where = about && channel!.serverId ? `https://discord.com/channels/${channel!.serverId}/${chatId}/${about}` : place(channel)
    for (const admin of this.config.admins) {
      try {
        await this.send(await this.transport.openDm(admin), { text: `${options.text}\nThis is about ${where}` })
      } catch (e) {
        this.log(`could not tell ${admin} by DM: ${e}`)
      }
    }
  }

  async signal(row: Row, emoji: string, on: boolean): Promise<void> {
    if (!emoji) return
    try {
      if (on) await this.transport.react(row.channelId, row.id, emoji)
      else await this.transport.unreact(row.channelId, row.id, emoji)
    } catch (e) {
      this.log(`reaction on ${row.id} failed: ${e}`)
    }
  }

  /** Gives a delivered message its outcome, and shows it on the message. */
  async settle(row: Row, outcome: Outcome): Promise<void> {
    if (row.state !== 'delivered') return
    this.store.resolve(row.id, outcome, this.now())
    if (row.kind === 'agent') return
    await this.signal(row, this.config.reactions.seen, false)
    if (outcome === 'done') await this.signal(row, this.config.reactions.done, true)
    if (outcome === 'no_reply_needed') await this.signal(row, this.config.reactions.noted, true)
  }
}
