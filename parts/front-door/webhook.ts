/**
 * Where the team sees an ask: a post in a Discord forum, made through a webhook under the asker's
 * name, like a guest in a shared Slack channel. Follow-ups and answers go into the same post.
 * The webhook only posts; the server never reads Discord.
 */

import { postWebhook, refusal } from '@wstack/common/webhook.ts'

export type DiscordOptions = {
  /** the forum's webhook URL (a secret: it posts as the webhook) */
  webhook: string
  /** the server (guild) id, for links to the posts */
  guild?: string
  fetcher?: typeof fetch
  sleep?: (ms: number) => Promise<unknown>
}

export type Posted = { thread: string; message: string }

/** Discord refuses a webhook username containing these. */
const BANNED = /discord|clyde/gi

/** Splits text into pieces of at most `size`, at a line break or space when there is one. */
export function split(text: string, size = 2000): string[] {
  const pieces: string[] = []
  let rest = text
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size / 2) cut = rest.lastIndexOf(' ', size)
    if (cut < size / 2) cut = size
    pieces.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^[\n ]/, '')
  }
  if (rest) pieces.push(rest)
  return pieces
}

export function username(name: string): string {
  return name.replace(BANNED, m => `${m[0]}​${m.slice(1)}`).slice(0, 80) || 'sb'
}

/** A forum post's title: the first line of the question, cut to Discord's 100. */
export function title(text: string): string {
  const first = text.trim().split('\n')[0]!.trim()
  return first.length > 100 ? `${first.slice(0, 99)}…` : first || 'Question'
}

export class Discord {
  constructor(private options: DiscordOptions) {}

  link(thread: string): string {
    return this.options.guild ? `https://discord.com/channels/${this.options.guild}/${thread}` : ''
  }

  /** Opens a post in the forum. `mention` is a bot's user id, the one ping this lets through. */
  async open(postTitle: string, content: string, as: string, mention?: string): Promise<Posted> {
    const pieces = split(mention ? `<@${mention}> ${content}` : content)
    const first = await this.execute({ thread_name: postTitle, content: pieces[0], username: username(as) }, undefined, mention)
    for (const piece of pieces.slice(1)) await this.execute({ content: piece, username: username(as) }, first.thread)
    return first
  }

  /** Posts into an existing post. */
  async post(thread: string, content: string, as: string): Promise<Posted> {
    let last: Posted | undefined
    for (const piece of split(content)) last = await this.execute({ content: piece, username: username(as) }, thread)
    return last!
  }

  private async execute(body: Record<string, unknown>, thread?: string, mention?: string): Promise<Posted> {
    const response = await postWebhook(
      this.options.webhook,
      { ...body, allowed_mentions: { parse: [], users: mention ? [mention] : [] } },
      { retries: 3, thread, fetcher: this.options.fetcher, sleep: this.options.sleep },
    )
    if (!response.ok) throw new Error(await refusal(response))
    const message = (await response.json()) as { id: string; channel_id: string }
    return { thread: message.channel_id, message: message.id }
  }
}
