import { describe, expect, test } from 'bun:test'
import { mkdtempSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Handoff } from './handoff.ts'

const WINDOW = 1_000_000

function setup(timeout = 60_000, dir = mkdtempSync(join(tmpdir(), 'handoff-'))) {
  const events: string[] = []
  const sent: string[] = []
  let now = 1_800_000_000_000
  let lastAsked = ''
  const h = new Handoff(
    { stateDir: dir, writeTimeoutMs: timeout },
    {
      send: text => {
        sent.push(text)
        events.push(`send ${text.split('.')[0]}`)
        const m = text.match(/handoff (h-[\d-]+) to/)
        if (m) lastAsked = m[1]!
      },
      interrupt: async () => void events.push('interrupt'),
      restart: reason => void events.push(`restart ${reason.replace(/h-[\d-]+/, 'ID')}`),
      stop: written => void events.push(`stop ${written ? 'written' : 'unwritten'}`),
      log: () => {},
      now: () => now,
    },
  )
  // the agent writes the note it was asked for, just now (at: its mtime, from now)
  const write = (at = 1000) => {
    const f = h.file(lastAsked)
    writeFileSync(f, '# handoff')
    utimesSync(f, new Date(now + at), new Date(now + at))
  }
  return { h, events, sent, write, dir, tick: (ms: number) => (now += ms), asked: () => lastAsked }
}

describe('handoffs, with compaction as the safety net', () => {
  test('the marks follow the window: under them nothing; past the first at turn end it asks, and restarts once the note is written', async () => {
    const { h, events, write } = setup()
    await h.onUsage(750_000, WINDOW, false)
    await h.onUsage(850_000, WINDOW, true) // mid-turn, under the second mark: wait for the turn to end
    expect(events).toEqual([])
    await h.onUsage(810_000, WINDOW, false)
    expect(events).toEqual(['send Your context is getting long'])
    h.onTurnEnd() // a turn that ends without the note does not restart
    expect(events).toHaveLength(1)
    write()
    h.onTurnEnd()
    expect(events).toEqual(['send Your context is getting long', 'restart handoff ID'])
    // a 200k window gets the same shares
    const small = setup()
    await small.h.onUsage(165_000, 200_000, false)
    expect(small.events).toEqual(['send Your context is getting long'])
  })

  test('idle 50 minutes with a long context: it asks while the cache is warm; short, busy or small: not', async () => {
    const { h, events, tick } = setup()
    await h.onUsage(250_000, WINDOW, false) // under the first mark
    h.onTurnEnd()
    tick(49 * 60_000)
    h.checkIdle(false)
    expect(events).toEqual([])
    tick(2 * 60_000)
    h.checkIdle(true) // a turn is running: not idle
    expect(events).toEqual([])
    h.checkIdle(false)
    expect(events).toEqual(['send You have been idle for a while with a long conversation, and this is the cheapest moment to hand off'])
    // a small context is left alone, however long it sits
    const small = setup()
    await small.h.onUsage(150_000, WINDOW, false)
    small.h.onTurnEnd()
    small.tick(5 * 60 * 60_000)
    small.h.checkIdle(false)
    expect(small.events).toEqual([])
  })

  test('past the second mark mid-turn it interrupts first, once', async () => {
    const { h, events } = setup()
    await h.onUsage(910_000, WINDOW, true)
    expect(events).toEqual(['interrupt', 'send Your context is getting long, so your turn was stopped'])
    await h.onUsage(950_000, WINDOW, true)
    expect(events).toHaveLength(2)
  })

  test('the turn it stops ends while a handoff is pending, not as a turn that is done', async () => {
    let during: boolean | null = null
    const h: Handoff = new Handoff({ stateDir: mkdtempSync(join(tmpdir(), 'handoff-')) }, { send: () => {}, interrupt: async () => void (during = h.pending), restart: () => {}, log: () => {} })
    expect(h.pending).toBe(false)
    await h.onUsage(910_000, WINDOW, true)
    expect([during, h.pending]).toEqual([true, true])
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
    await h.onUsage(810_000, WINDOW, false)
    await new Promise(r => setTimeout(r, 40))
    expect(events.at(-1)).toBe('restart handoff not written')
  })

  test('a restart that did not come from a handoff resumes once, asks for the note, and then starts fresh from it', async () => {
    const { h, write, dir, events } = setup()
    // an agent moving over with a conversation and no note yet: resumed, and asked at once
    expect(h.shouldResume(true, false)).toBe(true)
    h.askAfterResume()
    expect(events).toEqual(['send You were restarted by something other than a handoff (a deploy, a rebuild or a crash), and your conversation was resumed so that nothing in it is lost'])
    write()
    h.onTurnEnd()
    expect(events.at(-1)).toBe('restart handoff ID')
    // the start after that is planned: fresh, and told the note is current
    const next = setup(60_000, dir).h
    expect(next.shouldResume(true, false)).toBe(false)
    expect(next.startNotice()).toContain('ended by writing a handoff')
    // then a deploy: resumed again
    const deployed = setup(60_000, dir).h
    expect(deployed.shouldResume(true, false)).toBe(true)
    // which stops before the note is written (it may be what crashes): the next start is fresh, told it may be stale
    const crashed = setup(60_000, dir).h
    expect(crashed.shouldResume(true, false)).toBe(false)
    expect(crashed.startNotice()).toContain('may be stale')
    // and the one after that may resume again
    expect(setup(60_000, dir).h.shouldResume(true, false)).toBe(true)
  })

  test('a fresh start the manager asked for, or no conversation to resume, is never resumed', () => {
    const { h } = setup()
    expect(h.shouldResume(true, true)).toBe(false)
    expect(h.shouldResume(false, false)).toBe(false)
  })

  test('the next session reads the latest note: current after a planned handoff, stale after an unplanned restart', async () => {
    const { h, write, dir } = setup()
    expect(h.startNotice()).toBeNull() // never handed off
    await h.onUsage(810_000, WINDOW, false)
    write()
    h.onTurnEnd()
    const fresh = setup(60_000, dir).h
    expect(fresh.startNotice()).toContain('ended by writing a handoff')
    // the session after that one crashed without writing a new one
    const after = setup(60_000, dir).h
    expect(after.startNotice()).toContain('stale')
  })
})

describe('handoffs when the pod shuts down', () => {
  test('the agent is told its pod is shutting down; once the note is written it stops, and does not restart', () => {
    const { h, events, sent, write } = setup()
    expect(h.drain()).toBe(true)
    expect(events).toEqual(['send Your pod is shutting down (wstack is being updated, you are being restarted, or the machine is going down), and this session ends in a few minutes'])
    expect(sent[0]).toContain('Once you write your handoff, your session ends')
    expect(sent[0]).toContain('Messages that come in meanwhile wait for you')
    expect(h.drain()).toBe(true) // a second signal: nothing new
    expect(events).toHaveLength(1)
    write()
    h.onTurnEnd()
    expect(events.at(-1)).toBe('stop written')
    h.onCompacted()
    h.checkIdle(false)
    expect(events).toHaveLength(2)
  })

  test('a note written at once, stamped by the coarse clock a few ms before the request, still counts', () => {
    const { h, events, write } = setup()
    h.drain()
    write(-5)
    h.onTurnEnd()
    expect(events.at(-1)).toBe('stop written')
  })

  test('the session in the next pod starts from the note as a current one', () => {
    const first = setup()
    first.h.drain()
    first.write()
    first.h.onTurnEnd()
    const next = setup(60_000, first.dir)
    expect(next.h.shouldResume(true, false)).toBe(false)
    expect(next.h.startNotice()).toContain('Your previous one ended by writing a handoff for you')
  })

  test('a handoff already asked for is asked again, told why; no note by the first deadline: the turn is stopped and it is asked again; by the second, it stops anyway', () => {
    const { h, events } = setup(50)
    h.onCompacted() // asks for an ordinary handoff
    h.drain()
    expect(events.map(e => e.split(' (')[0])).toEqual(['send Your conversation was just compacted', 'send Your pod is shutting down'])
    return new Promise<void>(resolve =>
      setTimeout(() => {
        expect(events.slice(2)).toEqual(['interrupt', 'send Your turn was stopped: your pod is shutting down, and you have not written your handoff yet', 'stop unwritten'])
        resolve()
      }, 200),
    )
  })

  test('written after the turn was stopped: it stops with the note at the turn end', () => {
    const { h, events, write } = setup(50)
    h.drain()
    return new Promise<void>(resolve =>
      setTimeout(() => {
        expect(events.at(-1)).toBe('send Your turn was stopped: your pod is shutting down, and you have not written your handoff yet')
        write()
        h.onTurnEnd()
        expect(events.at(-1)).toBe('stop written')
        resolve()
      }, 75),
    )
  })

  test('the turn fails because the agent is signed out or at its limit: no note can come, so it stops at once', () => {
    for (const result of [
      { ok: false, error: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' },
      { ok: false, error: 'usage limit', limit: true },
    ]) {
      const { h, events } = setup()
      h.drain()
      h.onTurnEnd(result)
      expect(events.at(-1)).toBe('stop unwritten')
      expect(events).toHaveLength(2)
    }
  })

  test('a turn that fails for another reason, or stopped, gets the deadlines as before', () => {
    const { h, events } = setup()
    h.drain()
    h.onTurnEnd({ ok: false, error: 'interrupted' })
    h.onTurnEnd({ ok: false, error: 'error: API Error: 529 overloaded' })
    expect(events).toHaveLength(1)
  })

  test('signed out with no shutdown: an ordinary handoff waits, and the manager tells an admin', async () => {
    const { h, events } = setup()
    await h.onUsage(810_000, WINDOW, false)
    h.onTurnEnd({ ok: false, error: '401 Unauthorized' })
    expect(events).toHaveLength(1)
  })

  test('a restart already under way: nothing to wait for', () => {
    const { h, write } = setup()
    h.onCompacted()
    write()
    h.onTurnEnd() // restarting
    expect(h.drain()).toBe(false)
  })
})
