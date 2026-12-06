/**
 * When backups run: "HH:MM" once a day, or a five-field cron expression (minute hour
 * day-of-month month day-of-week), both read in a time zone. Only what the backup program needs:
 * numbers, names (mon, jan), `*`, ranges, lists and steps.
 */

export type Cron = { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean }

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

function field(text: string, min: number, max: number, names: string[] = [], nameBase = 0): Set<number> {
  const out = new Set<number>()
  const value = (s: string): number => {
    const i = names.indexOf(s.toLowerCase())
    if (i >= 0) return i + nameBase
    if (!/^\d+$/.test(s)) throw new Error(`not a number: ${s}`)
    return Number(s)
  }
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/') as [string, string | undefined]
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step: ${part}`)
    let [lo, hi] = [min, max]
    if (range !== '*') {
      const [a, b] = range.split('-') as [string, string | undefined]
      lo = value(a)
      hi = b === undefined ? (stepText === undefined ? lo : max) : value(b)
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`out of range: ${part}`)
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out
}

/** Reads "HH:MM" or a cron expression; throws on anything else. */
export function parseSchedule(schedule: string): Cron {
  const daily = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(schedule.trim())
  const text = daily ? `${Number(daily[2])} ${Number(daily[1])} * * *` : schedule.trim()
  const parts = text.split(/\s+/)
  if (parts.length !== 5) throw new Error(`schedule must be HH:MM or five cron fields: ${schedule}`)
  const [mi, h, dom, mon, dow] = parts as [string, string, string, string, string]
  const days = field(dow, 0, 7, DAYS)
  // 7 is Sunday too
  if (days.delete(7)) days.add(0)
  return {
    minute: field(mi, 0, 59),
    hour: field(h, 0, 23),
    dom: field(dom, 1, 31),
    month: field(mon, 1, 12, MONTHS, 1),
    dow: days,
    domAny: dom === '*',
    dowAny: dow === '*',
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** The wall clock in a time zone: minute, hour, day of month, month (1-12), weekday (0 = Sunday). */
export function wallClock(at: Date, tz = 'UTC'): { minute: number; hour: number; dom: number; month: number; dow: number; date: string } {
  let f = formatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    formatters.set(tz, f)
  }
  const p = Object.fromEntries(f.formatToParts(at).map(x => [x.type, x.value])) as Record<string, string>
  return {
    minute: Number(p.minute),
    hour: Number(p.hour),
    dom: Number(p.day),
    month: Number(p.month),
    dow: DAYS.indexOf(p.weekday!.toLowerCase().slice(0, 3)),
    date: `${p.year}-${p.month}-${p.day}`,
  }
}

/** Whether the schedule fires in the minute that holds `at`. */
export function fires(cron: Cron, at: Date, tz?: string): boolean {
  const w = wallClock(at, tz)
  if (!cron.minute.has(w.minute) || !cron.hour.has(w.hour) || !cron.month.has(w.month)) return false
  // cron's rule: when both days are given, either one will do
  if (!cron.domAny && !cron.dowAny) return cron.dom.has(w.dom) || cron.dow.has(w.dow)
  return cron.dom.has(w.dom) && cron.dow.has(w.dow)
}

/** How far back a missed run is looked for; a last backup older than this is overdue anyway. */
export const LOOKBACK_MS = 366 * 24 * 60 * 60_000

/**
 * Whether the schedule fired after `last` and up to `now`: a backup is due. With no last backup,
 * or one older than a year, it is due at once.
 */
export function due(cron: Cron, last: Date | null, now: Date, tz?: string): boolean {
  if (!last || now.getTime() - last.getTime() > LOOKBACK_MS) return true
  const minute = 60_000
  for (let t = Math.floor(now.getTime() / minute) * minute; t > last.getTime(); t -= minute) {
    if (fires(cron, new Date(t), tz)) return true
  }
  return false
}
