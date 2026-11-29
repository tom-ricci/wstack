import { describe, expect, test } from 'bun:test'
import { mkdtempSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Handoff } from './handoff.ts'

const WINDOW = 1_000_000

function setup(timeout = 60_000, dir = mkdtempSync(join(tmpdir(), 'handoff-'))) {
  const events: string[] = []
  let now = 1_800_000_000_000
  let lastAsked = ''
  const h = new Handoff(
    { stateDir: dir, writeTimeoutMs: timeout },
    {
      send: text => {
        events.push(`send ${text.split('.')[0]}`)
        const m = text.match(/handoff (h-[\d-]+) to/)
        if (m) lastAsked = m[1]!
      },
      interrupt: async () => void events.push('interrupt'),
      restart: reason => void events.push(`restart ${reason.replace(/h-[\d-]+/, 'ID')}`),
      log: () => {},
      now: () => now,
    },
  )
  // the agent writes the note it was asked for, just now
  const write = () => {
    const f = h.file(lastAsked)
    writeFileSync(f, '# handoff')
    utimesSync(f, new Date(now + 1000), new Date(now + 1000))
  }
  return { h, events, write, dir, tick: (ms: number) => (now += ms), asked: () => lastAsked }
}

describe('handoffs, with compaction as the safety net', () => {
  test('the marks follow the window: under them nothing; past the first at turn end it asks, and restarts once the note is written', async () => {
    const { h, events, write } = setup()
    await h.onUsage(250_000, WINDOW, false)
    await h.onUsage(350_000, WINDOW, true) // mid-turn, under the second mark: wait for the turn to end
    expect(events).toEqual([])
    await h.onUsage(310_000, WINDOW, false)
    expect(events).toEqual(['send Your context is getting long'])
    h.onTurnEnd() // a turn that ends without the note does not restart
    expect(events).toHaveLength(1)
    write()
    h.onTurnEnd()
    expect(events).toEqual(['send Your context is getting long', 'restart handoff ID'])
    // a 200k window gets the same shares
    const small = setup()
    await small.h.onUsage(65_000, 200_000, false)
    expect(small.events).toEqual(['send Your context is getting long'])
  })

  test('past the second mark mid-turn it interrupts first, once', async () => {
    const { h, events } = setup()
    await h.onUsage(410_000, WINDOW, true)
    expect(events).toEqual(['interrupt', 'send Your context is getting long, so your turn was stopped'])
    await h.onUsage(450_000, WINDOW, true)
    expect(events).toHaveLength(2)
  })

  test('after a compaction: asked for if nothing was written, checked if it was, and each request has its own id', async () => {
    const { h, events, write, tick, asked } = setup()
    h.onCompacted() // no request open: ask
    const first = asked()
    expect(events).toEqual(['send Your conversation was just compacted'])
    tick(2000)
    h.onCompacted() // asked, not written: ask again under a new id
    expect(asked()).not.toBe(first)
    write()
    h.onCompacted() // written: check it
    expect(events.at(-1)).toBe('send Your conversation was just compacted')
    expect(events).toHaveLength(3)
    h.onTurnEnd()
    expect(events.at(-1)).toBe('restart handoff ID')
  })

  test('a note that never comes: it restarts anyway when the time is up', async () => {
    const { h, events } = setup(20)
    await h.onUsage(310_000, WINDOW, false)
    await new Promise(r => setTimeout(r, 40))
    expect(events.at(-1)).toBe('restart handoff not written')
  })

  test('the next session reads the latest note: current after a planned handoff, stale after an unplanned restart', async () => {
    const { h, write, dir } = setup()
    expect(h.startNotice()).toBeNull() // never handed off
    await h.onUsage(310_000, WINDOW, false)
    write()
    h.onTurnEnd()
    const fresh = setup(60_000, dir).h
    expect(fresh.startNotice()).toContain('ended by writing a handoff')
    // the session after that one crashed without writing a new one
    const after = setup(60_000, dir).h
    expect(after.startNotice()).toContain('stale')
  })
})
