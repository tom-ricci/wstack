import { describe, expect, test } from 'bun:test'
import { DEFAULT_REACTIONS, DEFAULT_TIMING, type Config } from './config.ts'
import { Switchboard } from './core.ts'
import { FakeServer, FakeTransport } from './fake.ts'
import { SessionHost, type UserMessage } from './session-host.ts'
import { Store } from './store.ts'
import type { Notification } from './types.ts'

// running out of the plan's usage: wait for the reset, hold messages and reminders, then carry on

function host(now: () => number) {
  const store = new Store(':memory:')
  const logs: string[] = []
  const h = new SessionHost(store, l => void logs.push(l), now)
  return { h, store, logs }
}

const text = (m: UserMessage) => String(m.message.content)

describe('the session host, out of usage', () => {
  test('a rejected limit with a reset time: noted for the harness, and the stopped turn goes in again after it', async () => {
    let t = 1_000_000
    const { h, store } = host(() => t)
    const input = h.input()
    const uuid = h.send('please do the thing')
    const first = await input.next()
    expect(first.value!.uuid).toBe(uuid)
    h.observe({ type: 'command_lifecycle', command_uuid: uuid, state: 'started' })
    h.observe({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: (t + 3_600_000) / 1000 } })
    expect(store.getFact('limited_until')).toBe(String(t + 3_600_000))
    h.observe({ type: 'result', subtype: 'error_during_execution', errors: ['Claude AI usage limit reached'] })
    // not a failure of the agent's: the harness sees it idle, and nothing is reported
    expect(JSON.parse(store.getFact('session')!).state).toBe('idle')
    expect(h.status().limitedUntil).toBe(t + 3_600_000)
    // nothing comes out before the reset
    let next: IteratorResult<UserMessage> | null = null
    void input.next().then(v => void (next = v))
    await Bun.sleep(20)
    expect(next).toBeNull()
    // after it: a word on why, then the message it was handling
    t += 3_600_001
    h.observe({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } })
    await Bun.sleep(20)
    h.send('a new message')
    await Bun.sleep(20)
    expect(next).not.toBeNull()
    expect(text(next!.value)).toContain("ran out of usage")
    const again = await input.next()
    expect(text(again.value!)).toBe('please do the thing')
    expect(again.value!.uuid).not.toBe(uuid)
    expect(text((await input.next()).value!)).toBe('a new message')
  })

  test('using extra usage (overage) is not running out', () => {
    const { h, store } = host(() => 0)
    h.observe({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 100, overageStatus: 'allowed' } })
    expect(store.getFact('limited_until')).toBeNull()
  })

  test('a turn that fails on the limit with no reset time waits half an hour', () => {
    const t = 5_000_000
    const { h } = host(() => t)
    h.observe({ type: 'command_lifecycle', command_uuid: h.send('x'), state: 'started' })
    h.observe({ type: 'result', subtype: 'error_during_execution', errors: ['rate_limit'] })
    expect(h.limitedUntil).toBe(t + 30 * 60_000)
  })

  test('any other failure is still a failure', () => {
    const { h, store } = host(() => 0)
    h.observe({ type: 'command_lifecycle', command_uuid: h.send('x'), state: 'started' })
    h.observe({ type: 'result', subtype: 'error_during_execution', errors: ['tool crashed'] })
    expect(JSON.parse(store.getFact('session')!).state).toBe('failed')
    expect(h.limitedUntil).toBe(0)
  })
})

describe('the harness, out of usage', () => {
  test('messages wait with the parked reaction and the bot says when it is back; afterwards they go', async () => {
    let t = 1_700_000_000_000
    const server = new FakeServer(() => t)
    server.addUser('admin1', 'Sam')
    server.addUser('botA', 'Ada', true)
    server.addChannel({ id: 'general1', kind: 'text', name: 'general', serverId: 's1', serverName: 'Workshop' })
    const config: Config = {
      token: 'x', stateDir: '/tmp/limit-test', admins: ['admin1'], members: [], memberRoles: [], agents: [], servers: [], channels: ['general1'],
      timing: { ...DEFAULT_TIMING }, features: { plainHistory: true, pass: false, interrupt: false, addressedOnly: false, handoff: false },
      reactions: { ...DEFAULT_REACTIONS }, intents: { members: false, presence: false }, protectedPaths: [],
    }
    const store = new Store(':memory:')
    const got: Notification[] = []
    const core = new Switchboard({ config, store, transport: new FakeTransport(server, server.users.get('botA')!), now: () => t, emit: n => void got.push(n) })
    await core.start()
    store.setFact('limited_until', String(t + 3_600_000))
    const msg = server.post('admin1', 'general1', '<@botA> hello?')
    await Bun.sleep(10)
    await core.tick()
    await Bun.sleep(10)
    expect(got).toHaveLength(0)
    expect(core.isParked()).toBe(true)
    expect(server.presences.get('botA')?.text).toMatch(/^Out of usage: back at \d\d:\d\d UTC$/)
    expect(server.reactionsOf('botA', msg.id)).toContain(DEFAULT_REACTIONS.parked)
    t += 3_600_001
    await core.tick()
    await core.tick()
    await Bun.sleep(10)
    expect(core.isParked()).toBe(false)
    expect(got.some(n => n.content.includes('hello?'))).toBe(true)
  })
})
