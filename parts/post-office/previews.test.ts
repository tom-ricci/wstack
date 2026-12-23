import { describe, expect, test } from 'bun:test'
import { Core } from './core.ts'
import { FakeServer, FakeTransport, testConfig } from '@wstack/common/fake.ts'
import { Store } from '@wstack/common/store.ts'
import type { Notification } from '@wstack/common/types.ts'
import { createRouter } from '@wstack/router/router.ts'

// every delivered message with files gets their previews, not only those the router read

function world(previewer?: (a: { name: string }[]) => Promise<string | null>, more: Partial<ConstructorParameters<typeof Core>[0]> = {}) {
  const server = new FakeServer()
  server.addUser('admin1', 'Sam')
  server.addUser('botA', 'Ada', true)
  server.addChannel({ id: 'general1', kind: 'text', name: 'general', serverId: 's1', serverName: 'Workshop' })
  const dm = server.addChannel({ id: 'dm-admin1-botA', kind: 'dm', name: 'Sam', dmUserId: 'admin1' })
  const config = testConfig({ stateDir: '/tmp/previews-test', admins: ['admin1'], channels: ['general1'], features: {} })
  const got: Notification[] = []
  const asked: string[][] = []
  const core = new Core({
    config, store: new Store(':memory:'), transport: new FakeTransport(server, server.users.get('botA')!), emit: n => void got.push(n),
    ...(previewer ? { previewer: async a => (asked.push(a.map(x => x.name)), previewer(a)) } : {}),
    ...more,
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
      { agents: [{ id: 'botA', name: 'Ada' }], model: 'x' } as never,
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

  const memo = { attachments: [{ id: 'v1', name: 'voice-message.ogg', type: 'audio/ogg', size: 900_000, url: 'https://cdn/v.ogg' }] }

  test('a long voice memo holds up nothing else, and is not lost in it: it comes with its words once they are there', async () => {
    let done = (_text: string) => {}
    const w = world(() => new Promise<string>(resolve => void (done = resolve)), { filesHoldMs: 20 })
    await w.core.start()
    w.server.post('admin1', w.dm.id, 'the memo', memo)
    w.server.post('admin1', w.dm.id, 'and another thing')
    await settle()
    await w.core.tick()
    await w.core.tick()
    expect(w.got.map(n => n.content.includes('and another thing'))).toEqual([true])
    // the agent is told the memo is coming, so it doesn't fetch it itself
    expect(w.got[0]!.content).toContain('(voice-message.ogg) is still being transcribed. It comes to you')
    done('ALL OF WHAT SAM SAID')
    await settle()
    await w.core.tick()
    expect(w.got).toHaveLength(2)
    expect(w.got[1]!.content).toContain('ALL OF WHAT SAM SAID')
    expect(w.asked).toHaveLength(1)
  })

  test('files that are read quickly keep their place before what was said after them', async () => {
    const w = world(async () => (await Bun.sleep(20), 'THE NOTES'))
    await w.core.start()
    w.server.post('admin1', w.dm.id, 'see this', memo)
    w.server.post('admin1', w.dm.id, 'what do you think?')
    await Bun.sleep(60)
    await w.core.tick()
    expect(w.got[0]!.content).toContain('THE NOTES')
  })

  test('a voice memo to nobody in particular waits for the router, however long it takes, and has its words from it', async () => {
    let now = Date.now()
    let answer = (_a: { wake: string[]; attachments: string }) => {}
    const w = world(async () => 'READ TWICE', { now: () => now, selector: () => new Promise(resolve => void (answer = resolve)) })
    await w.core.start()
    w.server.post('admin1', 'general1', '', memo)
    await settle()
    now += 5 * 60_000
    await w.core.tick()
    expect(w.got).toHaveLength(0)
    answer({ wake: ['botA'], attachments: 'ALL OF WHAT SAM SAID' })
    await settle()
    await w.core.tick()
    expect(w.got).toHaveLength(1)
    expect(w.got[0]!.content).toContain('ALL OF WHAT SAM SAID')
    expect(w.asked).toEqual([])
  })

  test('the router gives no answer: every agent has the memo, as with any message', async () => {
    let now = Date.now()
    const w = world(async () => 'ITS WORDS', { now: () => now, selector: async () => null })
    await w.core.start()
    w.server.post('admin1', 'general1', '', memo)
    await settle()
    now += 60_000
    await w.core.tick()
    expect(w.got[0]!.content).toContain('ITS WORDS')
  })
})
