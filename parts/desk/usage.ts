/**
 * How much of the Claude plan is used, on every message an agent gets (Thomas: "so you know how
 * much usage you have, and so you can plan for running out of it"). The numbers are /usage's: the
 * five-hour and weekly windows, each with how much is used and when it resets. The whole team
 * shares one plan, so each agent sees the same numbers.
 *
 * The session's host asks the SDK for them every few minutes. The SDK marks the call experimental
 * (its name will change), so usage.test.ts fails the moment it does, and a failing call only means
 * the attribute is left out.
 */

export const USAGE_EVERY_MS = 5 * 60_000
/** At or past this, the attribute says so: time to plan for running out. */
export const USAGE_WARN = 80

type Window = { utilization: number | null; resets_at: string | null } | null | undefined
export type Usage = { rate_limits_available: boolean; rate_limits: { five_hour?: Window; seven_day?: Window } | null }

/** The name of the SDK's call, which is experimental and will change. */
export const SDK_USAGE = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

function when(iso: string | null, now: Date, longWindow: boolean): string {
  if (!iso) return ''
  const t = new Date(iso)
  if (Number.isNaN(t.getTime())) return ''
  const hm = `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')} UTC`
  if (!longWindow && t.getTime() - now.getTime() < 24 * 3600_000) return `resets ${hm}`
  const day = t.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
  return `resets ${day} ${hm}`
}

/** The attribute's text, e.g. "5h 34% (resets 07:00 UTC), week 61% (resets Mon 12:00 UTC)", or null. */
export function usageText(usage: Usage | null, now = new Date()): string | null {
  if (!usage?.rate_limits_available || !usage.rate_limits) return null
  const parts: string[] = []
  let high = false
  for (const [label, window, long] of [['5h', usage.rate_limits.five_hour, false], ['week', usage.rate_limits.seven_day, true]] as const) {
    if (window?.utilization === null || window?.utilization === undefined) continue
    const pct = Math.round(window.utilization)
    if (pct >= USAGE_WARN) high = true
    const reset = when(window.resets_at, now, long)
    parts.push(`${label} ${pct}%${reset ? ` (${reset})` : ''}`)
  }
  if (parts.length === 0) return null
  return `${parts.join(', ')}${high ? `; over ${USAGE_WARN}%: plan for running out` : ''}`
}

/** Keeps the latest numbers, asked for every few minutes. */
export class UsageWatch {
  private latest: string | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly ask: () => Promise<Usage>,
    private readonly log: (line: string) => void = () => {},
  ) {}

  start(): void {
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), USAGE_EVERY_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }

  async refresh(): Promise<void> {
    try {
      const text = usageText(await this.ask())
      if (text !== this.latest) this.log(`usage: ${text ?? 'none (no plan limits)'}`)
      this.latest = text
    } catch (e) {
      this.log(`usage: could not read it (${e})`)
    }
  }

  text(): string | null {
    return this.latest
  }
}

/** The SDK session's call, if it still has it under this name. */
export function sdkUsage(session: unknown): (() => Promise<Usage>) | null {
  const fn = (session as Record<string, unknown> | null)?.[SDK_USAGE]
  return typeof fn === 'function' ? () => (fn as (o: object) => Promise<Usage>).call(session, { skipBehaviors: true }) : null
}
