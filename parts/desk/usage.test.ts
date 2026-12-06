import { describe, expect, test } from 'bun:test'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { SDK_USAGE, sdkUsage, usageText, UsageWatch } from './usage.ts'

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
