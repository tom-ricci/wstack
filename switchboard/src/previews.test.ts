import { describe, expect, test } from 'bun:test'
import { DEFAULT_REACTIONS, DEFAULT_TIMING, type Config } from './config.ts'
import { Switchboard } from './core.ts'
import { FakeServer, FakeTransport } from './fake.ts'
import { Store } from './store.ts'
import type { Notification } from './types.ts'
import { createRouter } from './router.ts'

// every delivered message with files gets their previews, not only those the router read

function world(previewer?: (a: { name: string }[]) => Promise<string | null>) {
  const server = new FakeServer()
  server.addUser('admin1', 'Sam')
  server.addUser('botA', 'Ada', true)
  server.addChannel({ id: 'general1', kind: 'text', name: 'general', serverId: 's1', serverName: 'Workshop' })
  const dm = server.addChannel({ id: 'dm-admin1-botA', kind: 'dm', name: 'Sam', dmUserId: 'admin1' })
  const config: Config = {
    token: 'x', stateDir: '/tmp/previews-test', admins: ['admin1'], members: [], memberRoles: [], agents: [], servers: [], channels: ['general1'],
    timing: { ...DEFAULT_TIMING }, features: { plainHistory: true, pass: false, interrupt: false, addressedOnly: false, handoff: false },
    reactions: { ...DEFAULT_REACTIONS }, intents: { members: false, presence: false }, protectedPaths: [],
  }
  const got: Notification[] = []
  const asked: string[][] = []
  const core = new Switchboard({
    config, store: new Store(':memory:'), transport: new FakeTransport(server, server.users.get('botA')!), emit: n => void got.push(n),
    ...(previewer ? { previewer: async a => (asked.push(a.map(x => x.name)), previewer(a)) } : {}),
  })
  return { server, core, got, asked, dm }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0))
}

describe('file previews', () => {
  test('a DM with a file is handed over with its preview', async () => {
    const w = world(async a => `- ${a[0]!.name}: "the meeting notes say ship on Friday"`)
    await w.core.start()
    w.server.post('admin1', w.dm.id, 'see this', { attachments: [{ id: 'f1', name: 'notes.pdf', type: 'application/pdf', size: 2000, url: 'https://cdn/notes.pdf' }] })
    await settle()
    await w.core.tick()
    await settle()
    expect(w.asked).toEqual([['notes.pdf']])
    const delivered = w.got.find(n => n.content.includes('see this'))!
    expect(delivered.content).toContain("[A preview of the files on Sam's message; download_attachment has the files themselves]")
    expect(delivered.content).toContain('ship on Friday')
  })

  test('a message without files never asks; a failing preview leaves the message as it was', async () => {
    const w = world(async () => {
      throw new Error('converter down')
    })
    await w.core.start()
    w.server.post('admin1', w.dm.id, 'plain')
    w.server.post('admin1', w.dm.id, 'with a file', { attachments: [{ id: 'f2', name: 'a.txt', type: 'text/plain', size: 5, url: 'https://cdn/a.txt' }] })
    await settle()
    await w.core.tick()
    await settle()
    expect(w.asked).toEqual([['a.txt']])
    expect(w.got.some(n => n.content.includes('with a file'))).toBe(true)
    expect(w.got.every(n => !n.content.includes('A preview of the files'))).toBe(true)
  })

  test('without a previewer (no router), nothing changes', async () => {
    const w = world()
    await w.core.start()
    w.server.post('admin1', w.dm.id, 'see this', { attachments: [{ id: 'f1', name: 'notes.pdf', type: 'application/pdf', size: 2000, url: 'https://cdn/notes.pdf' }] })
    await settle()
    await w.core.tick()
    await settle()
    expect(w.got.find(n => n.content.includes('see this'))!.content).not.toContain('preview')
  })

  test("the router's preview: the files converted as the agents are shown them", async () => {
    const converted: string[] = []
    const router = createRouter(
      { agents: [{ id: 'botA', name: 'Ada' }], model: 'x', reading: false } as never,
      async () => ({ text: '{}' }) as never,
      0,
      async files => (converted.push(...files.map(f => f.name)), files.map(f => ({ index: f.index, text: 'TEXT OF ' + f.name }))),
    )
    const { attachments } = await router.preview({
      attachments: [{ name: 'a.txt', type: 'text/plain', size: 5 }],
      files: [{ index: 0, name: 'a.txt', type: 'text/plain', data: Buffer.from('hello').toString('base64') }],
    })
    expect(converted).toEqual(['a.txt'])
    expect(attachments).toContain('a.txt')
    expect(attachments).toContain('TEXT OF a.txt')
    expect((await router.preview({ attachments: [], files: [] })).attachments).toBe('')
  })
})
