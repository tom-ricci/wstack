import { describe, expect, test } from 'bun:test'
import { childrenOf, ended } from './restart.ts'

describe('the last session, before the next starts', () => {
  test('its processes are waited for, and killed if they stay', async () => {
    const quick = Bun.spawn(['sh', '-c', 'sleep 0.3'])
    const stubborn = Bun.spawn(['sh', '-c', 'trap "" TERM; echo up; while :; do sleep 0.1; done'], { stdout: 'pipe' })
    await stubborn.stdout.getReader().read()
    const running = childrenOf(process.pid)
    expect(running).toContain(quick.pid)
    expect(running).toContain(stubborn.pid)
    await ended([quick.pid, stubborn.pid], 800)
    expect(await quick.exited).toBe(0)
    await stubborn.exited
    expect(stubborn.signalCode).toBe('SIGKILL')
    expect(childrenOf(process.pid)).not.toContain(stubborn.pid)
  })

  test('nothing is waited for once they are gone', async () => {
    const p = Bun.spawn(['true'])
    await p.exited
    const before = Date.now()
    await ended([p.pid], 5000)
    expect(Date.now() - before).toBeLessThan(1000)
  })
})
