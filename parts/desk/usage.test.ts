import { describe, expect, test } from 'bun:test'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { resetNotices, SDK_USAGE, sdkUsage, type Usage, usageText, UsageWatch } from './usage.ts'

const now = new Date('2026-12-04T05:00:00Z')

describe('usage on every message', () => {
  test("the SDK's session still has the usage call under this name (experimental: a rename must fail here)", () => {
    const q = query({ prompt: (async function* () {})() as AsyncIterable<never>, options: { pathToClaudeCodeExecutable: '/nonexistent' } })
    expect(typeof (q as unknown as Record<string, unknown>)[SDK_USAGE]).toBe('function')
    expect(sdkUsage(q)).not.toBeNull()
    void q.return?.(undefined)
  })

  test('both windows, with when they reset', () => {
    expect(
      usageText({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 34.4, resets_at: '2026-12-04T07:00:00Z' }, seven_day: { utilization: 61, resets_at: '2026-12-07T12:00:00Z' } } }, now),
    ).toBe('5h 34% (resets 07:00 UTC), week 61% (resets Mon 12:00 UTC)')
  })

  test('past 80% it says to plan for running out', () => {
    expect(usageText({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 85, resets_at: null }, seven_day: { utilization: 40, resets_at: null } } }, now)).toBe(
      '5h 85%, week 40%; over 80%: plan for running out',
    )
  })

  test('nothing to say without plan limits (an API key) or numbers', () => {
    expect(usageText({ rate_limits_available: false, rate_limits: null }, now)).toBeNull()
    expect(usageText({ rate_limits_available: true, rate_limits: { five_hour: { utilization: null, resets_at: null } } }, now)).toBeNull()
  })

  test('a failing call keeps the last numbers and logs', async () => {
    let fail = false
    const logs: string[] = []
    const w = new UsageWatch(async () => {
      if (fail) throw new Error('down')
      return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: null } } }
    }, l => void logs.push(l))
    await w.refresh()
    fail = true
    await w.refresh()
    expect(w.text()).toBe('5h 10%')
    expect(logs.some(l => l.includes('could not read it'))).toBe(true)
  })
})

describe('a reset is told', () => {
  const at = (week: number, weekResets: string, fiveHour = 10, fiveResets = '2026-12-04T07:00:00Z'): Usage => ({
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: fiveHour, resets_at: fiveResets }, seven_day: { utilization: week, resets_at: weekResets } },
  })
  const later = new Date('2026-12-07T12:05:00Z')

  test('a window used past 80% whose reset time came and went', () => {
    expect(resetNotices(at(93, '2026-12-07T12:00:00Z'), at(0, '2026-12-14T12:00:00Z'), later)).toEqual([
      'Your weekly usage limit reset: it was at 93%, and is at 0% now. Work you held back for it can go ahead.',
    ])
  })

  test('or whose use fell sharply, whatever its reset time says', () => {
    expect(resetNotices(at(10, 'x', 88), at(10, 'x', 2), now)).toEqual([
      'Your five-hour usage limit reset: it was at 88%, and is at 2% now. Work you held back for it can go ahead.',
    ])
  })

  test('nothing for a window the agent never had to hold back for, or with no reading before', () => {
    expect(resetNotices(at(60, '2026-12-07T12:00:00Z'), at(0, '2026-12-14T12:00:00Z'), later)).toEqual([])
    expect(resetNotices(null, at(0, '2026-12-14T12:00:00Z'), later)).toEqual([])
    // the same window, still climbing
    expect(resetNotices(at(85, '2026-12-07T12:00:00Z'), at(87, '2026-12-07T12:00:00Z'), now)).toEqual([])
  })

  test('the watch tells it once, and remembers the last reading across restarts', async () => {
    let reading = at(93, '2026-12-07T12:00:00Z')
    let kept: Usage | null = null
    const saved = { get: () => kept, set: (u: Usage) => void (kept = u) }
    const told: string[] = []
    const first = new UsageWatch(async () => reading, () => {}, n => void told.push(n), saved, () => now)
    await first.refresh()
    // the desk restarts; the week resets while it is down
    reading = at(0, '2026-12-14T12:00:00Z')
    const second = new UsageWatch(async () => reading, () => {}, n => void told.push(n), saved, () => later)
    await second.refresh()
    await second.refresh()
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('weekly usage limit reset')
  })
})
