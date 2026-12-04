#!/usr/bin/env bun
/**
 * The schedule runner: sends agents a fixed message at set times (the morning brief at 07:00,
 * the job sweep at 13:00...). A program, not an agent, with a program token of its own: the post
 * office hands each message to the agent's session as a local message from it, and keeps it until
 * the agent takes it.
 *
 *   SWITCHBOARD_POST_OFFICE=http://manager:8765 SWITCHBOARD_PROGRAM_TOKEN=... bun schedule.ts schedule.json [--state FILE]
 *
 * schedule.json: [{ "agent": "a", "at": "07:00", "tz": "America/New_York", "days": ["mon", ...], "text": "..." }]
 * days is optional (every day without it). A time is sent once a day, in its own time zone. One
 * that was missed (the runner was down) is still sent if it is less than two hours late, and
 * dropped after that. The days each entry was last sent are kept in the state file, so a restart
 * sends nothing twice.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs'

export type Entry = { agent: string; at: string; tz?: string; days?: string[]; text: string }

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
/** A time missed by more than this is dropped rather than sent late. */
export const LATE_LIMIT_MIN = 120

/** The date ("2026-12-04"), weekday ("fri") and minute of the day in a time zone. */
export function localNow(now: Date, tz = 'UTC'): { date: string; day: string; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map(p => [p.type, p.value]),
  ) as Record<string, string>
  return { date: `${parts.year}-${parts.month}-${parts.day}`, day: parts.weekday!.toLowerCase().slice(0, 3), minute: Number(parts.hour) * 60 + Number(parts.minute) }
}

export function key(e: Entry): string {
  return `${e.agent}@${e.at}@${e.tz ?? 'UTC'}`
}

/** Whether an entry is due now: its time has come today, not too long ago, and it was not sent today. */
export function due(e: Entry, now: Date, lastSent: string | undefined): { due: boolean; date: string } {
  const local = localNow(now, e.tz)
  const [h, m] = e.at.split(':').map(Number) as [number, number]
  const at = h * 60 + m
  const today = !e.days || e.days.map(d => d.toLowerCase().slice(0, 3)).includes(local.day)
  const late = local.minute - at
  return { due: today && late >= 0 && late < LATE_LIMIT_MIN && lastSent !== local.date, date: local.date }
}

export function check(entries: Entry[]): string[] {
  const problems: string[] = []
  for (const [i, e] of entries.entries()) {
    if (!e.agent || !e.text) problems.push(`entry ${i}: needs agent and text`)
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(e.at ?? '')) problems.push(`entry ${i}: at must be HH:MM`)
    try {
      localNow(new Date(), e.tz)
    } catch {
      problems.push(`entry ${i}: no time zone ${e.tz}`)
    }
    for (const d of e.days ?? []) if (!DAYS.includes(d.toLowerCase().slice(0, 3))) problems.push(`entry ${i}: no day ${d}`)
  }
  return problems
}

async function main(): Promise<void> {
  const [file] = process.argv.slice(2).filter(a => !a.startsWith('--'))
  const i = process.argv.indexOf('--state')
  const stateFile = i >= 0 ? process.argv[i + 1]! : `${file}.state.json`
  const office = process.env.SWITCHBOARD_POST_OFFICE
  const token = process.env.SWITCHBOARD_PROGRAM_TOKEN
  const log = (line: string) => console.error(`schedule: ${line}`)
  if (!file || !office || !token) {
    log('usage: SWITCHBOARD_POST_OFFICE=... SWITCHBOARD_PROGRAM_TOKEN=... bun schedule.ts schedule.json [--state FILE]')
    process.exit(2)
  }
  const entries = JSON.parse(readFileSync(file, 'utf8')) as Entry[]
  const problems = check(entries)
  if (problems.length) {
    for (const p of problems) log(p)
    process.exit(2)
  }
  const sent: Record<string, string> = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}
  log(`${entries.length} entries`)
  for (;;) {
    for (const e of entries) {
      const d = due(e, new Date(), sent[key(e)])
      if (!d.due) continue
      try {
        const r = await fetch(new URL('/say', office), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ agent: e.agent, text: e.text }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!r.ok) {
          log(`${key(e)}: the post office answered ${r.status}; trying again shortly`)
          continue
        }
        sent[key(e)] = d.date
        writeFileSync(stateFile, JSON.stringify(sent, null, 2))
        log(`${key(e)}: sent`)
      } catch (err) {
        log(`${key(e)}: ${err}; trying again shortly`)
      }
    }
    await Bun.sleep(30_000)
  }
}

if (import.meta.main) await main()
