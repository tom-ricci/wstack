import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { type Expiring, expiryText, Logins, warnAt } from './logins.ts'

const DAY = 24 * 3600_000
const T0 = 1_800_000_000_000

/** Two agents' desks, a clock, and what the admins were told (as "id@days left"). */
function office() {
  const w = {
    now: T0,
    desks: { ada: T0 + 30 * DAY, bo: null } as Record<string, number | null | Error>,
    reachable: true,
    told: [] as string[][],
    file: join(mkdtempSync(join(tmpdir(), 'logins-')), 'told.json'),
    start: () =>
      new Logins({
        agents: [{ id: 'ada', name: 'Ada' }, { id: 'bo', name: 'Bo' }],
        ask: async id => {
          const d = w.desks[id]!
          if (d instanceof Error) throw d
          return d
        },
        tell: async (_, due) => {
          if (w.reachable) w.told.push(due.map(l => `${l.id}@${(l.expiresAt - w.now) / DAY}`))
          return w.reachable
        },
        file: w.file,
        now: () => w.now,
      }),
  }
  return w
}

describe('logins that run out', () => {
  test('the admins are told days before, the day before and once it has passed, each once', async () => {
    const w = office()
    const logins = w.start()
    // every six hours, from the sign-in to two days past the date
    for (let day = 0; day <= 32; day += 0.25) {
      w.now = T0 + day * DAY
      await logins.check()
    }
    expect(w.told).toEqual([['ada@5'], ['ada@1'], ['ada@0']])
    expect(logins.expiresAt('ada')).toBe(T0 + 30 * DAY)
    expect(logins.expiresAt('bo')).toBeUndefined()
  })

  test('a restart does not repeat it, a new login starts over, and a date read a little differently does not', async () => {
    const w = office()
    w.now = T0 + 26 * DAY
    await w.start().check()
    await w.start().check()
    expect(w.told).toHaveLength(1)
    w.desks.ada = T0 + 30 * DAY + 1000
    await w.start().check()
    expect(w.told).toHaveLength(1)
    // signed in again: nothing until that one runs out too
    w.desks.ada = T0 + 56 * DAY
    await w.start().check()
    expect(w.told).toHaveLength(1)
    w.now = T0 + 52 * DAY
    await w.start().check()
    expect(w.told).toHaveLength(2)
  })

  test('found late, it is said once, not once for each point it has passed', async () => {
    const w = office()
    w.now = T0 + 29.5 * DAY
    const logins = w.start()
    await logins.check()
    await logins.check()
    expect(w.told).toEqual([['ada@0.5']])
  })

  test('several at once are one message', async () => {
    const w = office()
    w.desks.bo = T0 + 28 * DAY
    w.now = T0 + 25 * DAY
    await w.start().check()
    expect(w.told).toEqual([['ada@5', 'bo@3']])
  })

  test('nobody could be told: tried again', async () => {
    const w = office()
    w.now = T0 + 26 * DAY
    w.reachable = false
    const logins = w.start()
    await logins.check()
    w.reachable = true
    await logins.check()
    expect(w.told).toEqual([['ada@4']])
  })

  test('a desk that is away keeps the date it gave: its login runs out all the same', async () => {
    const w = office()
    const logins = w.start()
    await logins.check()
    w.desks.ada = new Error('its desk is not linked')
    w.now = T0 + 26 * DAY
    await logins.check()
    expect(w.told).toEqual([['ada@4']])
    // a sign-in has the date read again
    w.desks.ada = T0 + 56 * DAY
    await logins.refresh('ada')
    expect(logins.expiresAt('ada')).toBe(T0 + 56 * DAY)
  })

  test('two rounds at once are one', async () => {
    const w = office()
    w.now = T0 + 26 * DAY
    const logins = w.start()
    await Promise.all([logins.check(), logins.check()])
    expect(w.told).toHaveLength(1)
  })

  test('the points', () => {
    expect(warnAt(T0 + 6 * DAY, T0)).toBeNull()
    expect(warnAt(T0 + 5 * DAY, T0)).toBe(5 * DAY)
    expect(warnAt(T0 + DAY / 2, T0)).toBe(DAY)
    expect(warnAt(T0 - 1, T0)).toBe(0)
  })

  test('the text: soonest first, with the time and the command', () => {
    const ada: Expiring = { id: 'ada', name: 'Ada', expiresAt: T0 + 5 * DAY }
    const bo: Expiring = { id: 'bo', name: 'Bo', expiresAt: T0 - 1000 }
    expect(expiryText([ada, bo], T0).split('\n')).toEqual([
      "**2 agents' logins need renewing**",
      "- **Bo**: ran out <t:1799999999:R>. It may work for a few more hours, then every turn fails until it's signed in again (`/wstack login agent:bo`).",
      '- **Ada**: runs out <t:1800432000:R>, on <t:1800432000:f> (`/wstack login agent:ada`).',
      'Sign in, then restart the agent: its session uses the new login once it starts again.',
    ])
    expect(expiryText([ada], T0)).toStartWith("**An agent's login needs renewing**")
  })
})
