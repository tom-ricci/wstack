/**
 * The rows of what the office sends (parts/post-office/office-log.ts): events, and messages as each
 * mailbox has them. Every value is made to fit its column here, so that one odd thing can't keep
 * the rest out: what isn't an event or a message at all is dropped.
 */

import { clean } from './clean.ts'

type Row = Record<string, unknown>
const isObject = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')
const flag = (v: unknown): number => (v === true || (typeof v === 'number' && v > 0) ? 1 : 0)
const count = (v: unknown, most: number): number => (typeof v === 'number' && v > 0 ? Math.min(most, Math.floor(v)) : 0)
/** A time in ms as the store takes it. What is no time of this century is none. */
const time = (v: unknown): string | null => (typeof v === 'number' && v > 978e9 && v < 4e12 ? new Date(v).toISOString() : null)
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Longer than anything the office says; a runaway line is cut. */
const LONGEST = 20_000

export function officeRows(body: unknown): { events: Row[]; messages: Row[] } | null {
  if (!isObject(body) || !(Array.isArray(body.events) || Array.isArray(body.messages))) return null
  const events = list(body.events).flatMap(e => {
    if (!isObject(e) || !str(e.name) || !str(e.id)) return []
    const attrs = Object.entries(isObject(e.attrs) ? e.attrs : {}).map(([k, v]) => [k, clean(str(v).slice(0, LONGEST))])
    return [{ agent: str(e.agent), session: '', ts: time(e.at) ?? new Date().toISOString(), source: 'office', name: str(e.name), id: str(e.id), attrs: Object.fromEntries(attrs) }]
  })
  const messages = list(body.messages).flatMap(m => {
    const ts = isObject(m) ? time(m.at) : null
    if (!isObject(m) || !ts || !str(m.agent) || !str(m.id)) return []
    return [{
      agent: str(m.agent), message_id: str(m.id), ts, chat_id: str(m.chatId), chat: str(m.chat), chat_kind: str(m.chatKind), parent: str(m.parent), sender_id: str(m.senderId), sender: str(m.sender),
      sender_kind: str(m.senderKind), addressed: str(m.addressed), text: clean(str(m.text)), reply_to: str(m.replyTo), files: list(m.files).map(str), edited: time(m.editedAt), state: str(m.state),
      handed_over: time(m.deliveredAt), outcome: str(m.outcome), settled: time(m.outcomeAt), missed: flag(m.missed), reminders: count(m.nudges, 65535), shown: flag(m.shown), deleted: flag(m.deleted),
    }]
  })
  return { events, messages }
}
