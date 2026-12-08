import { describe, expect, test } from 'bun:test'
import { step, text, type NudgeState } from './idle-nudge.ts'

const MIN = 60_000

describe('idle-nudge', () => {
  test('nudges after the idle time, then waits twice as long each time, up to the cap', () => {
    let s: NudgeState = { lastBusy: 0, lastNudge: 0, gapMin: 30 }
    const nudgedAt: number[] = []
    for (let t = 0; t <= 600; t++) {
      const r = step(s, false, t * MIN, 30, 240)
      if (r.nudge) nudgedAt.push(t)
      s = r.next
    }
    expect(nudgedAt).toEqual([30, 90, 210, 450])
  })

  test('working again resets the wait', () => {
    let s: NudgeState = { lastBusy: 0, lastNudge: 0, gapMin: 30 }
    s = step(s, false, 30 * MIN, 30, 240).next
    expect(s.gapMin).toBe(60)
    s = step(s, true, 40 * MIN, 30, 240).next
    expect(s.gapMin).toBe(30)
    expect(step(s, false, 69 * MIN, 30, 240).nudge).toBe(false)
    expect(step(s, false, 70 * MIN, 30, 240).nudge).toBe(true)
  })

  test('the line says how long, is plain text and short', () => {
    expect(text('Idle for {idle} min — check in', 45)).toBe('[idle-nudge] Idle for 45 min   check in')
    expect(text('x'.repeat(500), 1).length).toBe(400)
  })
})
