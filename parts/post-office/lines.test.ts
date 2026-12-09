import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FakeServer, FakeTransport, testConfig } from '@wstack/common/fake.ts'
import { linkedSide } from '@wstack/desk/linked.ts'
import { Store as Record } from '@wstack/common/store.ts'
import type { Notification } from '@wstack/common/types.ts'
import { Lines, type LineView } from './lines.ts'
import { PostOffice } from './postoffice.ts'

// the whole way, in one process: a program (the front door) opens a line for a caller, the agent
// gets it through the post office as a message from a `cli`, and its reply goes back on the line,
// to the caller's wait, and never to Discord

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c()
})
const until = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(20)
  }
}

async function office() {
  const dir = mkdtempSync(join(tmpdir(), 'lines-'))
  const server = new FakeServer()
  server.addUser('admin1', 'Sam')
  server.addUser('botA', 'Ada', true)
  server.addUser('botB', 'Bo', true)
  server.addChannel({ id: 'general', kind: 'text', name: 'general', serverId: 's1', serverName: 'Workshop' })
  const config = testConfig({ stateDir: '', admins: ['admin1'], agents: ['botA', 'botB'], channels: ['general'], features: {} })
  const bots = ['botA', 'botB']
  const lines = new Lines({ db: join(dir, 'lines.sqlite'), reactions: config.reactions })
  const post = new PostOffice({
    dir: join(dir, 'office'),
    mailboxes: [
      { id: 'ada', config, linkToken: 'ada-token-0123456789abcdef' },
      { id: 'bo', config, linkToken: 'bo-token-0123456789abcdefg' },
    ],
    // each mailbox its own bot, in the order they are listed
    transportFor: () => new FakeTransport(server, server.users.get(bots.shift()!)!),
    programs: [{ name: 'front-door', token: 'door-token-0123456789abcdef' }, { name: 'other', token: 'other-token-0123456789abcd' }],
    lines,
  })
  const http = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r, s) => post.server.upgrade(r, s), websocket: post.server.websocket })
  cleanup.push(() => http.stop(true), () => post.stop())
  await post.start()

  const got: Notification[] = []
  const side = linkedSide(
    { ...config, token: '', stateDir: join(dir, 'agent'), postOffice: `ws://127.0.0.1:${http.port}/link`, linkToken: 'ada-token-0123456789abcdef' },
    new Record(join(dir, 'agent', 'record.sqlite')),
    () => {},
    { deliver: n => (got.push(n), true), say: () => true, interrupt: async () => {}, permissionAnswer: () => {}, startAfresh: () => {} },
  )
  cleanup.push(() => side.stop())
  await side.start()

  // the program API, as the front door calls it
  const call = async (method: string, path: string, body?: object, token = 'door-token-0123456789abcdef') => {
    const r = await lines.fetch(new Request(`http://po${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined }), post.program(new Request('http://po', { headers: { authorization: `Bearer ${token}` } })))
    return { status: r!.status, body: (await r!.json()) as any }
  }
  return { server, lines, post, got, side, call }
}

describe('lines', () => {
  test('a caller opens a line to an agent, which hears it as a cli and answers on the line', async () => {
    const { server, got, side, call } = await office()
    const opened = await call('POST', '/lines', { caller: 'laptop claude', to: 'Ada', text: 'Which port does the router listen on?' })
    expect(opened.status).toBe(201)
    const line = opened.body as LineView
    expect(line).toMatchObject({ caller: 'laptop claude', agent: 'ada', agentName: 'Ada', status: 'waiting' })
    const waiting = call('GET', `/lines/${line.id}?caller=laptop%20claude&after=${line.cursor}&timeout=20`)

    await until(() => got.some(n => n.content.includes('Which port')))
    const delivered = got.find(n => n.content.includes('Which port'))!
    expect(delivered.meta).toMatchObject({ chat_id: line.id, sender: 'laptop claude', sender_role: 'cli', addressed: 'you', where: 'a line with laptop claude' })

    const result = await side.call('reply', { chat_id: line.id, text: '8766, on the router network only.' })
    expect(result.content[0]!.text).toContain('sent')
    const answered = (await waiting).body as LineView
    expect(answered.status).toBe('answered')
    expect(answered.messages.find(m => m.from === 'agent')).toMatchObject({ author: 'Ada', text: '8766, on the router network only.' })
    // nothing of it reached Discord
    expect(server.messages.some(m => m.content.includes('8766') || m.content.includes('Which port'))).toBe(false)
  })

  test('a mark is an outcome the caller sees, and either side may write on', async () => {
    const { got, side, call } = await office()
    const line = (await call('POST', '/lines', { caller: 'laptop', to: 'ada', text: 'FYI: the laptop build is green.' })).body as LineView
    await until(() => got.some(n => n.content.includes('laptop build')))
    const msg = got.find(n => n.content.includes('laptop build'))!
    await side.call('mark', { chat_id: line.id, message_id: msg.meta.message_id, outcome: 'no_reply_needed' })
    const seen = (await call('GET', `/lines/${line.id}?caller=laptop&after=${line.cursor}&timeout=5`)).body as LineView
    expect(seen.status).toBe('no_reply_needed')

    const more = await call('POST', `/lines/${line.id}`, { caller: 'laptop', text: 'And the tests too.' })
    expect(more.status).toBe(201)
    await until(() => got.some(n => n.content.includes('And the tests too.')))
  })

  test("a line is its caller's and its program's alone", async () => {
    const { call } = await office()
    const line = (await call('POST', '/lines', { caller: 'laptop', to: 'Ada', text: 'hello' })).body as LineView
    expect((await call('GET', `/lines/${line.id}?caller=someone`)).status).toBe(404)
    expect((await call('POST', `/lines/${line.id}`, { caller: 'someone', text: 'hi' })).status).toBe(404)
    expect((await call('GET', `/lines/${line.id}?caller=laptop`, undefined, 'other-token-0123456789abcd')).status).toBe(404)
    expect((await call('GET', `/lines?caller=laptop`, undefined, 'bad-token')).status).toBe(401)
    expect((await call('POST', '/lines', { caller: 'laptop', to: 'Nobody', text: 'hi' })).status).toBe(404)
  })

  test("the caller's inbox: lines with something new from their agents", async () => {
    const { got, side, call } = await office()
    const line = (await call('POST', '/lines', { caller: 'laptop', to: 'Ada', text: 'ping' })).body as LineView
    const inbox = call('GET', `/lines?caller=laptop&after=${line.cursor}&timeout=20`)
    await until(() => got.some(n => n.content.includes('ping')))
    await side.call('reply', { chat_id: line.id, text: 'pong' })
    const found = (await inbox).body as { lines: LineView[]; cursor: number }
    expect(found.lines.map(l => l.id)).toEqual([line.id])
    expect(found.lines[0]!.messages.at(-1)).toMatchObject({ from: 'agent', text: 'pong' })
    expect(found.cursor).toBeGreaterThan(line.cursor)
  })
})
