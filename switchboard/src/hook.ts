#!/usr/bin/env bun
/**
 * The Claude Code hook. It tells the record when the session starts and stops working, which is
 * what the presence in Discord shows, and at the end of a turn it stops the agent from going
 * idle while a message from a person still has no outcome.
 *
 * Wired to SessionStart, UserPromptSubmit and Stop (see hooks/hooks.json). It reads the hook's
 * JSON on stdin and answers on stdout the way Claude Code's hooks expect.
 */

import { existsSync } from 'fs'
import { join } from 'path'
import { loadConfig } from './config.ts'
import { excerpt, place } from './format.ts'
import { Store } from './store.ts'

type HookInput = { hook_event_name?: string; stop_hook_active?: boolean }

async function main(): Promise<void> {
  let input: HookInput = {}
  try {
    input = JSON.parse(await Bun.stdin.text()) as HookInput
  } catch {}
  const config = loadConfig()
  const path = join(config.stateDir, 'record.sqlite')
  if (!existsSync(path)) return
  const store = new Store(path)
  const now = Date.now()
  const event = input.hook_event_name ?? process.argv[2] ?? ''
  store.setFact('hook_seen', String(now))

  if (event === 'PostToolUse') {
    // a heartbeat: the agent is doing something. the server reads this to tell working from stuck
    store.setFact('alive', String(now))
    return
  }

  if (event === 'Notification') {
    // Claude Code is telling the person at the terminal something, usually that it is waiting
    // for them. nobody is at the terminal, so the server passes it on (see core.ts)
    const raw = input as Record<string, unknown>
    const message = [raw.message, raw.title].find(v => typeof v === 'string') as string | undefined
    store.setFact('attention', JSON.stringify({ at: now, message: message ?? 'Claude Code is waiting for input at its terminal' }))
    return
  }

  if (event === 'StopFailure') {
    // the turn ended in an error. the server makes that visible (see reportFailure in core.ts)
    const raw = input as Record<string, unknown>
    const kind = typeof raw.error === 'string' ? raw.error : 'error'
    const details = typeof raw.error_details === 'string' ? raw.error_details : ''
    const error = details ? `${kind}: ${details}` : kind
    // when the failed turn began, so the server can tell which messages it was working on
    try {
      const before = JSON.parse(store.getFact('session') ?? '{}') as { state?: string; at?: number }
      if (before.state === 'working' && before.at) store.setFact('failed_turn_start', String(before.at))
    } catch {}
    store.setFact('session', JSON.stringify({ state: 'failed', at: now, hook: true, error }))
    return
  }

  if (event !== 'Stop') {
    const state = event === 'UserPromptSubmit' ? 'working' : 'idle'
    store.setFact('session', JSON.stringify({ state, at: now, hook: true }))
    return
  }

  // the turn is ending. messages from people that were handed over and have no outcome yet,
  // and that the agent has not been reminded of, are a reason to keep going once
  // only those the agent had in front of it during this turn: a message handed over while it
  // was busy is still waiting in Claude Code's queue, and will get a turn of its own next
  let turnStart = now
  try {
    const session = JSON.parse(store.getFact('session') ?? '{}') as { state?: string; at?: number }
    if (session.state === 'working' && session.at) turnStart = session.at
  } catch {}
  const open = store
    .open()
    .filter(r => (r.kind === 'admin' || r.kind === 'member') && r.nudges === 0)
    .filter(r => (r.deliveredAt ?? 0) <= turnStart + 2000)
  if (open.length > 0 && !input.stop_hook_active) {
    for (const row of open) store.countNudge(row.id, now)
    const lines = open.map(
      r => `- ${r.authorName} in ${place(store.channel(r.channelId))}: "${excerpt(r.content, 160)}" (chat_id ${r.channelId}, message_id ${r.id})`,
    )
    const reason =
      `Before you stop: ${open.length === 1 ? 'this message from a person has' : 'these messages from people have'} no outcome on Discord yet.\n` +
      lines.join('\n') +
      '\nReply to each, or call mark with "done" or "no_reply_needed", so the sender can see it was handled. If you are still working on one, say so in a short reply.'
    console.log(JSON.stringify({ decision: 'block', reason }))
    return
  }
  store.setFact('session', JSON.stringify({ state: 'idle', at: now, hook: true }))
}

await main().catch(() => {})
