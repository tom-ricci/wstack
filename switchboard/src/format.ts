/**
 * Turning recorded messages into what the agent reads, and the agent's text into what Discord
 * accepts.
 */

import type { Row } from './store.ts'
import type { Addressed, ChannelInfo, Mention, SenderKind } from './types.ts'

/** Discord's limit on one message. */
export const MESSAGE_LIMIT = 2000

export function excerpt(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…'
}

/**
 * A value for a notification attribute. Names and quoted text are written by other people, and
 * end up inside a tag the model reads, so anything that could close or forge the tag is removed.
 */
export function attr(value: string, max = 200): string {
  return excerpt(value.replace(/[<>"'`\r\n]/g, ' '), max)
}

export function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16)
}

/** Where a message was said, in words: "#general", "#to-dos › Fix the build", "a DM". */
export function place(channel: ChannelInfo | null): string {
  if (!channel) return 'an unknown channel'
  if (channel.kind === 'dm') return 'a DM'
  if (channel.parentName) return `#${channel.parentName} › ${channel.name}`
  return `#${channel.name}`
}

export function roleWord(kind: SenderKind): string {
  return kind === 'agent' ? 'agent' : kind
}

/** Replaces raw mention codes with the names they stand for. */
export function readable(content: string, mentions: Mention[], channelName: (id: string) => string | null): string {
  let out = content
  for (const m of mentions) out = out.replaceAll(`<@${m.id}>`, `@${m.name}`).replaceAll(`<@!${m.id}>`, `@${m.name}`)
  return out.replace(/<#(\d+)>/g, (whole, id: string) => {
    const name = channelName(id)
    return name ? `#${name}` : whole
  })
}

function mentionsOf(row: Row): Mention[] {
  try {
    return JSON.parse(row.mentions) as Mention[]
  } catch {
    return []
  }
}

export function rowText(row: Row, channelName: (id: string) => string | null): string {
  return readable(row.content, mentionsOf(row), channelName)
}

/**
 * Text written by someone else, made safe to sit next to the harness's own labels: a line that
 * starts like one of those labels, or text that looks like the tag a delivery is wrapped in,
 * could otherwise pass for something the harness said.
 */
export function neutral(text: string): string {
  return text
    .replace(/^(\s*)\[(?=Earlier in |The message\]|Said in |Edited\.|Reminder\])/gm, '$1［')
    .replace(/<(\/?)channel/gi, '‹$1channel')
}

/** A message's own text, as handed to the session. */
export function bodyText(row: Row, channelName: (id: string) => string | null): string {
  return neutral(rowText(row, channelName))
}

/** One line of context: who said what to whom, and when. */
export function contextLine(row: Row, selfId: string, channelName: (id: string) => string | null): string {
  const to = mentionsOf(row)
    .filter(m => m.id !== row.authorId)
    .map(m => (m.id === selfId ? 'you' : m.name))
  const arrow = to.length > 0 ? ` → ${to.join(', ')}` : ''
  const who = row.kind === 'self' ? 'You' : `${row.authorName} (${roleWord(row.kind)})`
  return `${clock(row.createdAt)} ${who}${arrow}: ${neutral(excerpt(rowText(row, channelName), 600))}`
}

/**
 * The text of one delivery: the message itself, with what was said around it that the agent has
 * not seen. With nothing around it, just the message.
 */
export function deliveryText(
  row: Row,
  before: Row[],
  after: Row[],
  channel: ChannelInfo | null,
  selfId: string,
  channelName: (id: string) => string | null,
  plain = false,
): string {
  const text = bodyText(row, channelName) || '(no text)'
  if (before.length === 0 && after.length === 0) return text
  const parts: string[] = []
  const where = place(channel)
  if (before.length > 0) {
    parts.push(plain ? `[Earlier in ${where}]` : `[Earlier in ${where}, not yet shown to you. Context only.]`)
    for (const r of before) parts.push(contextLine(r, selfId, channelName))
    parts.push('')
  }
  parts.push('[The message]')
  parts.push(text)
  if (after.length > 0) {
    parts.push('')
    parts.push(`[Said in ${where} since that message. Check it before you answer.]`)
    for (const r of after) parts.push(contextLine(r, selfId, channelName))
  }
  return parts.join('\n')
}

export function addressedWord(addressed: Addressed): string {
  return addressed
}

/**
 * Splits text into messages Discord accepts, at paragraph breaks where it can, then line
 * breaks, then spaces. A code block cut in two is closed and reopened so both halves render.
 */
export function chunk(text: string, limit = MESSAGE_LIMIT): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  let reopen = ''
  while (rest.length > 0) {
    const room = limit - reopen.length - 4
    let piece: string
    if (reopen.length + rest.length <= limit) {
      piece = rest
      rest = ''
    } else {
      let cut = rest.lastIndexOf('\n\n', room)
      if (cut < room / 2) cut = rest.lastIndexOf('\n', room)
      if (cut < room / 2) cut = rest.lastIndexOf(' ', room)
      if (cut <= 0) cut = room
      piece = rest.slice(0, cut)
      rest = rest.slice(cut).replace(/^\s+/, '')
    }
    let body = reopen + piece
    const fences = body.match(/^```.*$/gm) ?? []
    if (fences.length % 2 === 1 && rest.length > 0) {
      const opener = fences[fences.length - 1]!
      body += '\n```'
      reopen = opener + '\n'
    } else {
      reopen = ''
    }
    out.push(body)
  }
  return out
}
