import { afterEach, describe, expect, test } from 'bun:test'
import { AgentLink, LinkServer } from '@wstack/common/link.ts'
import { testConfig } from '@wstack/common/fake.ts'
import { Store } from '@wstack/common/store.ts'
import { SqliteOutbox } from '@wstack/post-office/postoffice.ts'
import { linkedSide } from './linked.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c()
})

const until = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await Bun.sleep(10)
  if (!check()) throw new Error('timed out')
}

describe("the agent's side of the post office", () => {
  test('says when the office comes back with other tools, and only then', async () => {
    const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' as const, properties: {} } })
    let tools = [tool('reply')]
    let hellos = 0
    const ada = new AgentLink('ada', new SqliteOutbox(':memory:'))
    ada.handle('hello', () => (hellos++, { agent: 'ada', bot: { id: 'b', name: 'Ada' }, tools, instructions: '' }))
    const links = new LinkServer(new Map([['ada', ada]]), t => (t === 't' ? 'ada' : null), () => {}, () => {})
    const sockets = new Set<{ close(): void }>()
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, s) => links.upgrade(request, s),
      websocket: { ...links.websocket, open: ws => (sockets.add(ws), links.websocket.open?.(ws)) },
    })
    let changed = 0
    const side = linkedSide({ ...testConfig(), postOffice: `ws://127.0.0.1:${server.port}/link`, linkToken: 't' }, new Store(':memory:'), () => {}, {
      deliver: () => true,
      say: () => true,
      permissionAnswer: () => {},
      startAfresh: () => {},
      toolsChanged: () => void changed++,
    })
    cleanup.push(() => server.stop(true), () => side.stop())
    /** The link drops, and the desk signs in again. */
    const again = async () => {
      const before = hellos
      for (const s of [...sockets]) s.close()
      sockets.clear()
      await until(() => hellos > before)
      await Bun.sleep(50)
    }

    await side.start()
    expect(changed).toBe(0)
    await again()
    expect(changed).toBe(0)
    tools = [tool('reply'), tool('desktop_help')]
    await again()
    expect(changed).toBe(1)
    expect(side.tools().map(t => t.name)).toEqual(['reply', 'desktop_help'])
  })
})
