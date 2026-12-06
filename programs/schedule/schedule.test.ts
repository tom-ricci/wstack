import { describe, expect, test } from 'bun:test'
import { check, due, localNow, type Entry } from './schedule.ts'

describe('the schedule', () => {
  const brief: Entry = { agent: 'a', at: '07:00', tz: 'America/New_York', text: 'Run the morning brief.' }

  test('due at its time in its own time zone, once a day', () => {
    // 07:00 in New York is 12:00 UTC in December
    expect(due(brief, new Date('2026-12-04T11:59:00Z'), undefined).due).toBe(false)
    expect(due(brief, new Date('2026-12-04T12:00:00Z'), undefined)).toEqual({ due: true, date: '2026-12-04' })
    expect(due(brief, new Date('2026-12-04T12:30:00Z'), '2026-12-04').due).toBe(false)
    expect(due(brief, new Date('2026-12-05T12:00:00Z'), '2026-12-04').due).toBe(true)
  })

  test('a missed time is sent up to two hours late, then dropped', () => {
    expect(due(brief, new Date('2026-12-04T13:59:00Z'), undefined).due).toBe(true)
    expect(due(brief, new Date('2026-12-04T14:00:00Z'), undefined).due).toBe(false)
  })

  test('only on its days', () => {
    const weekdays: Entry = { ...brief, days: ['mon', 'tue', 'wed', 'thu', 'fri'] }
    // 2026-12-05 is a Saturday
    expect(localNow(new Date('2026-12-05T12:00:00Z'), 'America/New_York').day).toBe('sat')
    expect(due(weekdays, new Date('2026-12-05T12:00:00Z'), undefined).due).toBe(false)
    expect(due(weekdays, new Date('2026-12-04T12:00:00Z'), undefined).due).toBe(true)
  })

  test('a bad entry is refused before anything runs', () => {
    expect(check([{ agent: 'a', at: '7am', text: 'x' }, { agent: 'a', at: '07:00', tz: 'Mars/Base', text: 'x' }, { agent: 'a', at: '07:00', days: ['funday'], text: 'x' }])).toEqual([
      'entry 0: at must be HH:MM',
      'entry 1: no time zone Mars/Base',
      'entry 2: no day funday',
    ])
  })
})
