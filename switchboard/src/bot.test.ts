import { describe, expect, test } from 'bun:test'
import { buttons, commands, press, respond, type BotDeps, type Ops } from './bot.ts'
import { createManager, type ManagedAgent, type Runner } from './manager.ts'

function fakeOps() {
  const done: string[] = []
  const ops: Ops = {
    agents: () => [{ id: '101', name: 'Ada' }, { id: '102', name: 'Bo' }],
    restart: async n => (done.push(`restart ${n}`), { action: 'restarted' }),
    fresh: async (n, r) => (done.push(`fresh ${n} (${r})`), { action: 'started afresh' }),
    stop: async n => (done.push(`stop ${n}`), { action: 'stopped' }),
    start: async n => (done.push(`start ${n}`), { action: 'started' }),
    stopAll: async () => (done.push('stop all'), { action: 'stopped', stopped: ['Ada', 'Bo'] }),
    startAllAgain: async () => void done.push('start all'),
    status: async () => [
      { name: 'Ada', running: true, lastReport: { event: 'started', at: 1_000_000 - 120_000 }, freshStarts: 1 },
      { name: 'Bo', running: false, lastReport: null, freshStarts: 0 },
    ],
  }
  const deps: BotDeps = {
    ops,
    admins: ['admin1'],
    desks: () => [{ name: 'Ada', linked: true, parked: false, open: 2, session: 'working' }],
  }
  return { deps, done }
}

describe("the manager's bot", () => {
  test('only admins get anything done, by command or button', async () => {
    const { deps, done } = fakeOps()
    expect((await respond(deps, 'someone', 'Mallory', 'stop', { agent: 'all' })).reply).toContain('Only the admins')
    expect((await press(deps, 'someone', 'Mallory', 'restart:Ada')).reply).toContain('Only the admins')
    expect(done).toEqual([])
  })

  test('status shows each agent with what the post office knows of it', async () => {
    const { deps } = fakeOps()
    const { reply } = await respond(deps, 'admin1', 'Sam', 'status', {}, 1_000_000)
    expect(reply).toBe(
      '**Ada**: running, linked, session working, 2 open, last report: started 2m ago, 1 fresh start this hour\n**Bo**: stopped',
    )
  })

  test('each command does its one thing and says so in the ops log', async () => {
    const { deps, done } = fakeOps()
    expect(await respond(deps, 'admin1', 'Sam', 'restart', { agent: 'Ada' })).toEqual({ reply: 'Ada: restarted', log: 'Sam restarted Ada: restarted' })
    expect((await respond(deps, 'admin1', 'Sam', 'fresh', { agent: 'Bo', reason: 'stuck on a loop' })).log).toBe('Sam started Bo afresh (stuck on a loop): started afresh')
    await respond(deps, 'admin1', 'Sam', 'stop', { agent: 'Bo' })
    await respond(deps, 'admin1', 'Sam', 'start', { agent: 'Bo' })
    expect((await respond(deps, 'admin1', 'Sam', 'stop', { agent: 'all' })).reply).toBe('stopped: Ada, Bo')
    await respond(deps, 'admin1', 'Sam', 'start', { agent: 'all' })
    expect(done).toEqual(['restart Ada', 'fresh Bo (Sam: stuck on a loop)', 'stop Bo', 'start Bo', 'stop all', 'start all'])
  })

  test("a notice's buttons do what they say", async () => {
    const { deps, done } = fakeOps()
    const row = buttons('Ada', ['restart', 'fresh'])[0]!.toJSON() as { components: { custom_id: string; label: string }[] }
    expect(row.components.map(c => [c.custom_id, c.label])).toEqual([['restart:Ada', 'Restart'], ['fresh:Ada', 'Fresh start']])
    await press(deps, 'admin1', 'Sam', 'restart:Ada')
    await press(deps, 'admin1', 'Sam', 'fresh:Ada')
    expect(done).toEqual(['restart Ada', 'fresh Ada (Sam asked for a fresh start)'])
  })

  test('the commands offer the agents by name, and all only where it makes sense', () => {
    const defs = commands([{ name: 'Ada' }, { name: 'Bo' }])
    const choices = (name: string) => (defs.find(d => d.name === name)!.options![0] as { choices: { value: string }[] }).choices.map(c => c.value)
    expect(choices('restart')).toEqual(['Ada', 'Bo'])
    expect(choices('stop')).toEqual(['Ada', 'Bo', 'all'])
  })
})

describe('the manager behind the bot', () => {
  const agents: ManagedAgent[] = [{ id: '101', name: 'Ada' }]
  const runner = (calls: string[]): Runner => ({
    running: async () => true,
    start: async (a, fresh) => void calls.push(`${fresh ? 'fresh' : 'start'} ${a.name}`),
    stop: async a => void calls.push(`stop ${a.name}`),
  })

  test("an admin's fresh start asks the agent itself when it can be asked, else goes to the runner", async () => {
    const calls: string[] = []
    const asked: string[] = []
    const m = createManager({ agents, port: 0, model: 'x', reading: false } as never, runner(calls), () => {}, {
      askFresh: async (a, reason) => (asked.push(`${a.name}: ${reason}`), true),
    })
    expect(await m.fresh('ada', 'Sam asked')).toEqual({ action: 'started afresh' })
    expect(asked).toEqual(['Ada: Sam asked'])
    expect(calls).toEqual([])
  }, 10_000)

  test('a failed turn that a fresh start does not cure becomes a notice with buttons', async () => {
    const notices: unknown[] = []
    const m = createManager({ agents, port: 0, model: 'x', reading: false } as never, runner([]), () => {}, { notice: n => void notices.push(n) })
    await m.report({ agent: '101', event: 'failed', error: 'tool crashed' })
    expect(notices).toEqual([{ agent: '101', name: 'Ada', text: "Ada's turn failed: tool crashed", actions: ['restart', 'fresh'] }])
  })

  test('stop and start one agent by name', async () => {
    const calls: string[] = []
    const m = createManager({ agents, port: 0, model: 'x', reading: false } as never, runner(calls))
    expect(await m.stop('Ada')).toEqual({ action: 'stopped' })
    expect(await m.start('Ada')).toEqual({ action: 'started' })
    expect(await m.stop('nobody')).toEqual({ action: 'unknown agent' })
    expect(calls).toEqual(['stop Ada', 'start Ada'])
  })
})
