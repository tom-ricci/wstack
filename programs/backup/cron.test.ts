import { describe, expect, test } from 'bun:test'
import { due, fires, parseSchedule, wallClock } from './cron.ts'

describe('when backups run', () => {
  test('"HH:MM" is once a day, in its own time zone', () => {
    const daily = parseSchedule('03:00')
    // 03:00 in New York is 08:00 UTC in December
    expect(fires(daily, new Date('2026-12-04T08:00:30Z'), 'America/New_York')).toBe(true)
    expect(fires(daily, new Date('2026-12-04T08:01:00Z'), 'America/New_York')).toBe(false)
    expect(fires(daily, new Date('2026-12-04T03:00:00Z'), 'America/New_York')).toBe(false)
    expect(fires(daily, new Date('2026-12-04T03:00:00Z'))).toBe(true)
  })

  test('cron: steps, ranges, lists and names', () => {
    const every6h = parseSchedule('0 */6 * * *')
    expect([...every6h.hour]).toEqual([0, 6, 12, 18])
    const weekdays = parseSchedule('30 2 * * mon-fri')
    // 2026-12-05 is a Saturday
    expect(fires(weekdays, new Date('2026-12-05T02:30:00Z'))).toBe(false)
    expect(fires(weekdays, new Date('2026-12-04T02:30:00Z'))).toBe(true)
    expect([...parseSchedule('0 0 1 jan,jul *').month]).toEqual([1, 7])
    // 7 is Sunday as well as 0
    expect([...parseSchedule('0 0 * * 7').dow]).toEqual([0])
    expect([...parseSchedule('5/20 * * * *').minute]).toEqual([5, 25, 45])
  })

  test('with both days given, either one will do', () => {
    // the 1st of the month, or any Monday
    const c = parseSchedule('0 4 1 * 1')
    expect(fires(c, new Date('2026-12-01T04:00:00Z'))).toBe(true) // a Tuesday, the 1st
    expect(fires(c, new Date('2026-12-07T04:00:00Z'))).toBe(true) // a Monday
    expect(fires(c, new Date('2026-12-08T04:00:00Z'))).toBe(false)
  })

  test('a bad schedule is refused', () => {
    for (const s of ['3am', '24:00', '* * * *', '60 * * * *', '0 0 * * fun', '*/0 * * * *', '5-1 * * * *']) expect(() => parseSchedule(s)).toThrow()
  })

  test('due when the schedule fired since the last backup; at once when there is none', () => {
    const daily = parseSchedule('03:00')
    const tz = 'UTC'
    expect(due(daily, null, new Date('2026-12-04T12:00:00Z'), tz)).toBe(true)
    // backed up at 03:00:10 today: not again until tomorrow's 03:00
    const last = new Date('2026-12-04T03:00:10Z')
    expect(due(daily, last, new Date('2026-12-04T03:00:40Z'), tz)).toBe(false)
    expect(due(daily, last, new Date('2026-12-05T02:59:59Z'), tz)).toBe(false)
    expect(due(daily, last, new Date('2026-12-05T03:00:00Z'), tz)).toBe(true)
    // the pod was down at 03:00: due as soon as it is back
    expect(due(daily, last, new Date('2026-12-05T09:30:00Z'), tz)).toBe(true)
    // more than a year since: due whatever the schedule says
    expect(due(parseSchedule('0 0 1 1 *'), new Date('2025-01-01T00:00:00Z'), new Date('2026-12-04T00:00:00Z'), tz)).toBe(true)
  })

  test('the wall clock in a time zone', () => {
    expect(wallClock(new Date('2026-12-05T02:00:00Z'), 'America/New_York')).toEqual({ minute: 0, hour: 21, dom: 4, month: 12, dow: 5, date: '2026-12-04' })
  })
})
