/**
 * The office bot for tests: what People hands it lands in a FakeServer (fake.ts), as the office
 * bot's own messages, so a test reads the cards and DMs as people would see them.
 */

import type { FakeServer } from '@wstack/common/fake.ts'
import type { Card, CardRef, OfficeChat, Where } from '../people.ts'

/** A card as text: its title, body, and buttons in brackets, or what became of it. */
export function drawn(card: Card): string {
  const buttons = card.buttons.map(b => ('url' in b ? `[${b.label} ↗]` : `[${b.label}]`))
  if (card.review) buttons.push(`[${card.review.label ?? 'Review'}…]`)
  const shown = card.status === 'open' ? buttons : card.buttons.filter(b => 'url' in b).map(b => `[${b.label} ↗]`)
  return [`**${card.title}**`, card.body, card.outcome ?? '', shown.join(' ')].filter(Boolean).join('\n')
}

export class FakeOfficeChat implements OfficeChat {
  readonly typing_: string[] = []
  /** The pictures cards came with. */
  readonly pictures: Uint8Array[] = []

  constructor(
    readonly server: FakeServer,
    readonly botId = '9000',
  ) {
    server.addUser(botId, 'wstack', true)
  }

  /** The DM channel between the office bot and a user. */
  dmChannel(user: string): string {
    const id = `dm-${user}`
    if (!this.server.channels.has(id)) this.server.addChannel({ id, kind: 'dm', name: `dm with ${user}`, dmUserId: user })
    return id
  }

  async postCard(to: Where, card: Card, picture?: Uint8Array): Promise<CardRef> {
    if (picture) this.pictures.push(new Uint8Array(picture))
    const channel = 'user' in to ? this.dmChannel(to.user) : to.channel
    return { channel, message: this.server.post(this.botId, channel, drawn(card)).id }
  }

  async editCard(ref: CardRef, card: Card): Promise<void> {
    this.server.editMessage(ref.message, drawn(card))
  }

  async dm(user: string, text: string, replyTo?: string): Promise<string[]> {
    return [this.server.post(this.botId, this.dmChannel(user), text, replyTo ? { replyTo } : {}).id]
  }

  async typing(user: string): Promise<void> {
    this.typing_.push(user)
  }

  async say(channel: string, text: string): Promise<string> {
    return this.server.post(this.botId, channel, text).id
  }

  /** What the office bot said last in a channel. */
  last(channel: string): string | undefined {
    return this.server.messages.filter(m => m.channelId === channel && m.authorId === this.botId).at(-1)?.content
  }
}
