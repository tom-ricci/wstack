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
 * One program for the whole team, in the post office: with SWITCHBOARD_POST_OFFICE and
 * SWITCHBOARD_PROGRAM_TOKEN, it asks GET /agents what each session is doing, and sends with
 * POST /say, as the program its token names. Every agent there is nudged (or those named with
 * --agent); --idle-for ID=MIN gives one agent its own idle time.
 *
 *   bun idle-nudge.ts [--agent ID]... [--idle MIN] [--idle-for ID=MIN]... [--max-gap MIN] [--message TEXT] [--once] [--dry-run]
 */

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
  // an agent's own idle time, by id or name
  const idleFor = new Map(args.flatMap((a, i) => (a === '--idle-for' && /^[^=]+=\d+$/.test(args[i + 1] ?? '') ? [args[i + 1]!.split('=') as [string, string]] : [])).map(([k, v]) => [k, Number(v)]))
  const maxGapMin = Number(value('--max-gap') ?? 240)
  const message = value('--message') ?? DEFAULT_MESSAGE
  const once = args.includes('--once')
  const dryRun = args.includes('--dry-run')
  const log = (line: string) => console.error(`idle-nudge: ${line}`)

  const office = process.env.SWITCHBOARD_POST_OFFICE
  const token = process.env.SWITCHBOARD_PROGRAM_TOKEN
  if (!office || !token) {
    log('SWITCHBOARD_POST_OFFICE and SWITCHBOARD_PROGRAM_TOKEN are needed')
    process.exit(1)
  }
  const states = new Map<string, NudgeState>()
  const idleOf = (a: Agent) => idleFor.get(a.id) ?? idleFor.get(a.name) ?? idleMin

  async function look(): Promise<void> {
    const now = Date.now()
    const r = await fetch(new URL('/agents', office), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) })
    if (!r.ok) return log(`the post office answered ${r.status}`)
    for (const a of (await r.json()) as Agent[]) {
      if (only.length && !only.includes(a.id) && !only.includes(a.name)) continue
      // a session that is not there (restarting, parked for a deploy, out of usage) is not idle
      const busy = !a.linked || a.parked || a.session === 'working' || (a.limitedUntil ?? 0) > now
      const idle = idleOf(a)
      const s = step(states.get(a.id) ?? { lastBusy: now, lastNudge: 0, gapMin: idle }, busy, now, idle, maxGapMin)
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
  }

  for (;;) {
    await look().catch(e => log(`${e}`))
    if (once) return
    await Bun.sleep(60_000)
  }
}

if (import.meta.main) await main()
