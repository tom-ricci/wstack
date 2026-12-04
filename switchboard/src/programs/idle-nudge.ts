#!/usr/bin/env bun
/**
 * idle-nudge: reminds an agent that has been idle a while that it may owe something. A program,
 * not an agent; its lines are automated, never a person's instruction or approval.
 *
 * Idle: the agent's session has not been working for --idle minutes (default 30). After a nudge the
 * wait doubles each time the agent stays idle (30, 60, 120 ... capped at --max-gap, default 240),
 * and goes back to --idle as soon as it is seen working, so an agent with nothing to do is not
 * pinged at a fixed rate.
 *
 * Two ways to run:
 * - through the post office, for every agent there (or those named with --agent), with
 *   SWITCHBOARD_POST_OFFICE and SWITCHBOARD_PROGRAM_TOKEN: it asks GET /agents what each session is
 *   doing, and sends with POST /say, as the program its token names
 * - next to one agent's host, in its container (the default): it asks the host's socket, and runs
 *   the agent's own hook first if there is one (~/.config/idle-nudge/hook: print the text to send,
 *   print nothing for the default, or exit 3 to skip this nudge; the gap still doubles)
 *
 *   bun idle-nudge.ts [--agent ID]... [--idle MIN] [--max-gap MIN] [--message TEXT] [--once] [--dry-run]
 */

import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export const DEFAULT_MESSAGE =
  "You have been idle for {idle} min. What's up: anything you owe or could move forward? Check your to-dos, journal and Discord; if there is truly nothing, say so in one line and stop."

/** What the nudger remembers of one agent. */
export type NudgeState = { lastBusy: number; lastNudge: number; gapMin: number }

/**
 * One look at an agent: busy resets the wait; idle long enough means a nudge now (and the state
 * after it). null: nothing to do.
 */
export function step(state: NudgeState, busy: boolean, now: number, idleMin: number, maxGapMin: number): { nudge: boolean; idleFor: number; next: NudgeState } {
  if (busy) return { nudge: false, idleFor: 0, next: { ...state, lastBusy: now, gapMin: idleMin } }
  const since = (now - Math.max(state.lastBusy, state.lastNudge)) / 60_000
  if (since < state.gapMin) return { nudge: false, idleFor: 0, next: state }
  return {
    nudge: true,
    idleFor: Math.floor((now - state.lastBusy) / 60_000),
    next: { ...state, lastNudge: now, gapMin: Math.min(state.gapMin * 2, maxGapMin) },
  }
}

export function text(message: string, idleFor: number): string {
  return `[idle-nudge] ${message.replace('{idle}', String(idleFor))}`.replace(/[^\x20-\x7e]/g, ' ').slice(0, 400)
}

type Agent = { id: string; name: string; linked: boolean; parked: boolean; session: string | null; limitedUntil?: number }

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const value = (flag: string) => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : undefined
  }
  const only = args.flatMap((a, i) => (a === '--agent' && args[i + 1] ? [args[i + 1]!] : []))
  const idleMin = Number(value('--idle') ?? 30)
  const maxGapMin = Number(value('--max-gap') ?? 240)
  const message = value('--message') ?? DEFAULT_MESSAGE
  const once = args.includes('--once')
  const dryRun = args.includes('--dry-run')
  const log = (line: string) => console.error(`idle-nudge: ${line}`)

  const office = process.env.SWITCHBOARD_POST_OFFICE
  const token = process.env.SWITCHBOARD_PROGRAM_TOKEN
  const states = new Map<string, NudgeState>()
  const stateOf = (id: string, now: number) => states.get(id) ?? { lastBusy: now, lastNudge: 0, gapMin: idleMin }

  async function look(): Promise<void> {
    const now = Date.now()
    if (office && token) {
      const r = await fetch(new URL('/agents', office), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) })
      if (!r.ok) return log(`the post office answered ${r.status}`)
      for (const a of (await r.json()) as Agent[]) {
        if (only.length && !only.includes(a.id) && !only.includes(a.name)) continue
        // a session that is not there (restarting, parked for a deploy, out of usage) is not idle
        const busy = !a.linked || a.parked || a.session === 'working' || (a.limitedUntil ?? 0) > now
        const s = step(stateOf(a.id, now), busy, now, idleMin, maxGapMin)
        states.set(a.id, s.next)
        if (!s.nudge) continue
        const line = text(message, s.idleFor)
        if (dryRun) console.log(`would send ${a.name}: ${line}`)
        else {
          const sent = await fetch(new URL('/say', office), {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({ agent: a.id, text: line }),
          })
          log(`${a.name}: ${sent.ok ? 'nudged' : `not nudged (${sent.status})`}`)
        }
      }
      return
    }
    // next to one agent's host
    const unix = join(process.env.SWITCHBOARD_STATE_DIR ?? join(homedir(), '.local/state/switchboard'), 'host.sock')
    const status = await fetch('http://host/status', { unix }).then(r => r.json() as Promise<{ busy?: boolean; limitedUntil?: number }>).catch(() => null)
    if (!status) return log('the host does not answer')
    // out of usage counts as busy: a nudge would only wait for the reset too
    const s = step(stateOf('self', now), status.busy === true || (status.limitedUntil ?? 0) > now, now, idleMin, maxGapMin)
    states.set('self', s.next)
    if (!s.nudge) return
    let line = text(message, s.idleFor)
    const hook = join(homedir(), '.config/idle-nudge/hook')
    if (existsSync(hook)) {
      const h = Bun.spawnSync([hook], { timeout: 60_000 })
      if (h.exitCode === 3) return log('the hook says there is nothing to do; skipped')
      const out = h.stdout.toString().trim()
      if (h.exitCode === 0 && out) line = text(out, s.idleFor)
    }
    if (dryRun) return console.log(`would send: ${line}`)
    const r = await fetch('http://host/say', { unix, method: 'POST', body: JSON.stringify({ text: line, from: 'idle-nudge' }), headers: { 'content-type': 'application/json' } })
    log(r.ok ? 'nudged' : `not nudged (${r.status})`)
  }

  for (;;) {
    await look().catch(e => log(`${e}`))
    if (once) return
    await Bun.sleep(60_000)
  }
}

if (import.meta.main) await main()
