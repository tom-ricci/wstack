import { describe, expect, test } from 'bun:test'
import { mkdtempSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Handoff } from './handoff.ts'

function setup(timeout = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'))
  const events: string[] = []
  let now = 1_800_000_000_000
  const h = new Handoff(
    { stateDir: dir, writeTimeoutMs: timeout },
    {
      send: text => void events.push(`send ${text.split('.')[0]}`),
      interrupt: async () => void events.push('interrupt'),
      restart: reason => void events.push(`restart ${reason}`),
      log: () => {},
      now: () => now,
    },
  )
  // the agent writes its note "now"
  const write = () => {
    writeFileSync(h.file, '# handoff')
    utimesSync(h.file, new Date(now + 1000), new Date(now + 1000))
  }
  return { h, events, write, dir, tick: (ms: number) => (now += ms) }
}

describe('handoff instead of compaction', () => {
  test('below the marks nothing happens; past the soft mark at turn end it asks, and restarts once the note is written', async () => {
    const { h, events, write } = setup()
    await h.onUsage(50, 100, false)
    await h.onUsage(80, 100, true) // mid-turn, under the hard mark: wait for the turn to end
    expect(events).toEqual([])
    await h.onUsage(72, 100, false)
    expect(events).toEqual(['send Your context is filling up'])
    h.onTurnEnd() // a turn that ends without the note does not restart
    expect(events).toHaveLength(1)
    write()
    h.onTurnEnd()
    expect(events).toEqual(['send Your context is filling up', 'restart handoff'])
  })

  test('past the hard mark mid-turn it interrupts first', async () => {
    const { h, events } = setup()
    await h.onUsage(93, 100, true)
    expect(events).toEqual(['interrupt', 'send Your context is nearly full, so your turn was stopped'])
    await h.onUsage(97, 100, true) // asked already: once only
    expect(events).toHaveLength(2)
  })

  test('an automatic compaction is blocked and becomes a handoff; one a person asked for goes ahead', async () => {
    const { h, events } = setup()
    expect(await h.onPreCompact('manual')).toEqual({})
    expect(events).toEqual([])
    expect(await h.onPreCompact('auto')).toMatchObject({ decision: 'block' })
    expect(events).toEqual(['interrupt', 'send Your context is full, so your turn was stopped'])
  })

  test('a note that never comes: it restarts anyway when the time is up', async () => {
    const { h, events } = setup(20)
    await h.onUsage(75, 100, false)
    await new Promise(r => setTimeout(r, 40))
    expect(events.at(-1)).toBe('restart handoff not written')
  })

  test('the next session is told to read the note: current after a planned handoff, stale after an unplanned restart', async () => {
    const { h, write, dir } = setup()
    expect(h.startNotice()).toBeNull() // never handed off
    await h.onUsage(75, 100, false)
    write()
    h.onTurnEnd()
    const fresh = new Handoff({ stateDir: dir }, { send() {}, interrupt: async () => {}, restart() {}, log() {} })
    expect(fresh.startNotice()).toContain('ended by writing a handoff')
    // the session after that one crashed without a new handoff
    const after = new Handoff({ stateDir: dir }, { send() {}, interrupt: async () => {}, restart() {}, log() {} })
    expect(after.startNotice()).toContain('stale')
  })

  test('a set size hands off well before a 1M window would compact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-'))
    const events: string[] = []
    const h = new Handoff({ stateDir: dir, atTokens: 300_000 }, { send: t => void events.push(t.split('.')[0]!), interrupt: async () => void events.push('interrupt'), restart() {}, log() {} })
    await h.onUsage(250_000, 967_000, false)
    expect(events).toEqual([])
    await h.onUsage(305_000, 967_000, false)
    expect(events).toEqual(['Your context is filling up'])
    const g = new Handoff({ stateDir: mkdtempSync(join(tmpdir(), 'handoff-')), atTokens: 300_000 }, { send: t => void events.push(t.split('.')[0]!), interrupt: async () => void events.push('interrupt'), restart() {}, log() {} })
    await g.onUsage(390_000, 967_000, true) // mid-turn past a quarter above it
    expect(events.slice(-2)).toEqual(['interrupt', 'Your context is nearly full, so your turn was stopped'])
  })
})
