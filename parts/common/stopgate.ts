/**
 * What the Stop hook decides at the end of a turn, shared by the hook script (interactive Claude
 * Code) and the headless host: messages from people that were handed over and have no outcome
 * yet, and that the agent has not been reminded of, are a reason to keep going once.
 */

import { excerpt, place } from './format.ts'
import type { Store } from './store.ts'
import { isPerson } from './types.ts'

export function stopGate(store: Store, now: number, alreadyBlocked: boolean): { decision: 'block'; reason: string } | null {
  // only those the agent had in front of it during this turn: a message handed over while it
  // was busy is still waiting in Claude Code's queue, and will get a turn of its own next
  let turnStart = now
  try {
    const session = JSON.parse(store.getFact('session') ?? '{}') as { state?: string; at?: number }
    if (session.state === 'working' && session.at) turnStart = session.at
  } catch {}
  const open = store
    .open()
    .filter(r => isPerson(r.kind) && r.nudges === 0)
    .filter(r => (r.deliveredAt ?? 0) <= turnStart + 2000)
  if (open.length === 0 || alreadyBlocked) return null
  for (const row of open) store.countNudge(row.id, now)
  const lines = open.map(
    r => `- ${r.authorName} in ${place(store.channel(r.channelId))}: "${excerpt(r.content, 160)}" (chat_id ${r.channelId}, message_id ${r.id})`,
  )
  const reason =
    `Before you stop: ${open.length === 1 ? 'this message from a person has' : 'these messages from people have'} no outcome on Discord yet.\n` +
    lines.join('\n') +
    '\nReply to each, or call mark with "done" or "no_reply_needed", so the sender can see it was handled. If you are still working on one, say so in a short reply.'
  return { decision: 'block', reason }
}
