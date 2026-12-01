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
      park: (order, written) => void events.push(`park ${order.id} ${written ? 'written' : 'unwritten'}`),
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

describe('handoffs for a deploy', () => {
  const order = { id: 'p-1', reason: 'deploy 4d1a2b0', notes: '- tables go out as images', others: ['Agent C', 'Agent D'] }

  test('the agent is told what is coming and who else is parking; once the note is written it parks, and does not restart', () => {
    const { h, events, sent, write } = setup()
    h.prepare(order)
    expect(events).toEqual(['send A deploy is coming (deploy 4d1a2b0)'])
    expect(sent[0]).toContain('Your container, or even the whole machine it runs on, may be restarted')
    expect(sent[0]).toContain('Once you write your handoff, your session will end.')
    expect(sent[0]).toContain('Agent C and Agent D are being redeployed as well, and are going through the same process as you. Do not try to communicate with them')
    h.prepare(order) // the same order again, from the next poll: nothing new
    expect(events).toHaveLength(1)
    write()
    h.onTurnEnd()
    expect(events).toEqual(['send A deploy is coming (deploy 4d1a2b0)', 'park p-1 written'])
    h.onCompacted()
    h.checkIdle(false)
    expect(events).toHaveLength(2)
  })

  test('the session after the deploy starts from the note as a current one, with the patch notes, once', () => {
    const first = setup()
    first.h.prepare(order)
    first.write()
    first.h.onTurnEnd()
    const next = setup(60_000, first.dir)
    expect(next.h.shouldResume(true, false)).toBe(false)
    const notice = next.h.startNotice()!
    expect(notice).toContain('Your previous one ended by writing a handoff for you')
    expect(notice).toContain('What changed in the deploy you were restarted for:\n- tables go out as images')
    expect(setup(60_000, first.dir).h.startNotice()).not.toContain('What changed')
  })

  test('a handoff already asked for is asked again with the deploy\'s words; no note by the first deadline: the turn is stopped and it is asked again; by the second, it parks anyway', () => {
    const { h, events } = setup(50)
    h.onCompacted() // asks for an ordinary handoff
    h.prepare({ id: 'p-2', others: [] })
    expect(events.map(e => e.split(' (')[0])).toEqual(['send Your conversation was just compacted', 'send A deploy is coming'])
    return new Promise<void>(resolve =>
      setTimeout(() => {
        expect(events.slice(2)).toEqual(['interrupt', 'send Your turn was stopped: a deploy is waiting for your handoff, and you have not written it yet', 'park p-2 unwritten'])
        resolve()
      }, 200),
    )
  })

  test('written after the turn was stopped: it parks with the note at the turn end', () => {
    const { h, events, write } = setup(50)
    h.prepare({ id: 'p-3', others: [] })
    return new Promise<void>(resolve =>
      setTimeout(() => {
        expect(events.at(-1)).toBe('send Your turn was stopped: a deploy is waiting for your handoff, and you have not written it yet')
        write()
        h.onTurnEnd()
        expect(events.at(-1)).toBe('park p-3 written')
        resolve()
      }, 75),
    )
  })
})
