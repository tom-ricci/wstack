import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DEFAULT_REACTIONS, DEFAULT_TIMING, type Config } from '../config.ts'
import { FakeServer, FakeTransport } from '../fake.ts'
import { linkedSide } from '../linked.ts'
import { PostOffice } from '../postoffice.ts'
import { Store as Record } from '../store.ts'
import type { Notification } from '../types.ts'
import { Store as Asks } from './asks.ts'
import { createApp } from './frontdoor.ts'
import type { Ask, WaitResult } from './protocol.ts'
import { Discord as Webhook } from './webhook.ts'

// the whole way, in one process: an outside agent asks at the front door, the ask becomes a forum
// post on a fake Discord, the team's agent gets it through the post office, and its answer tool
// sends the one answer back to the waiting asker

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

describe('the front door through the post office', () => {
  test('an outside ask reaches the agent as a forum post, and its answer tool answers the asker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'door-'))
    const server = new FakeServer()
    server.addUser('admin1', 'Sam')
    server.addUser('botA', 'Ada', true)
    server.addUser('hook', 'webhook', true)
    server.addChannel({ id: 'bridge', kind: 'forum', name: 'bridge', serverId: 's1', serverName: 'Workshop' })

    // a webhook into the fake Discord: a new post in the forum, or a message in a post, as a guest
    let posts = 0
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const body = JSON.parse(String(init?.body)) as { content: string; username: string; thread_name?: string }
      let thread = url.searchParams.get('thread_id')
      if (!thread) {
        thread = `post${++posts}`
        server.addChannel({ id: thread, kind: 'forum_post', name: body.thread_name!, parentId: 'bridge', serverId: 's1', serverName: 'Workshop' })
      }
      server.users.get('hook')!.name = body.username
      const msg = server.post('hook', thread, body.content, { webhook: true })
      return Response.json({ id: msg.id, channel_id: thread })
    }) as typeof fetch

    const asks = new Asks(':memory:')
    const clientKey = asks.addKey('oryx · codex', 'client')!
    const door = createApp(
      { db: ':memory:', publicUrl: 'http://door', team: { Ada: 'botA' } },
      { store: asks, discord: new Webhook({ webhook: 'https://discord.com/api/webhooks/1/x', fetcher }), log: () => {} },
    )

    const config: Config = {
      token: 'x', stateDir: '', admins: ['admin1'], members: [], memberRoles: [], agents: [], servers: [], channels: ['bridge'],
      timing: { ...DEFAULT_TIMING }, features: { plainHistory: true, pass: false, interrupt: false, addressedOnly: false, handoff: false },
      reactions: { ...DEFAULT_REACTIONS }, intents: { members: false, presence: false }, protectedPaths: [],
    }
    const office = new PostOffice({
      dir: join(dir, 'office'),
      desks: [{ id: 'ada', config, linkToken: 't' }],
      transportFor: () => new FakeTransport(server, server.users.get('botA')!),
      answer: (id, author, text) => door.answer(id, author, text),
    })
    const http = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r, s) => office.server.upgrade(r, s), websocket: office.server.websocket })
    cleanup.push(() => http.stop(true), () => office.stop())
    await office.start()

    // the agent: its session is a stand-in that answers whatever ask it is handed
    const got: Notification[] = []
    const side = linkedSide(
      { ...config, token: '', stateDir: join(dir, 'agent'), postOffice: `ws://127.0.0.1:${http.port}/link`, linkToken: 't' },
      new Record(join(dir, 'agent', 'record.sqlite')),
      () => {},
      { deliver: n => (got.push(n), true), say: () => true, interrupt: async () => {}, permissionAnswer: () => {}, startAfresh: () => {} },
    )
    cleanup.push(() => side.stop())
    await side.start()
    expect(side.tools().map(t => t.name)).toContain('answer')

    // the outside agent asks, naming Ada, and waits
    const call = (method: string, path: string, body?: object) =>
      door.fetch(new Request(`http://door${path}`, { method, headers: { authorization: `Bearer ${clientKey}` }, body: body ? JSON.stringify(body) : undefined }))
    const ask = (await (await call('POST', '/v1/asks', { text: 'Which port does the router listen on?', to: 'Ada' })).json()) as Ask
    const waiting = call('GET', `/v1/asks/${ask.id}/wait?timeout=20`).then(r => r.json() as Promise<WaitResult>)

    // it reaches the agent as a message in the forum post, naming it, with the ask's id
    await until(() => got.some(n => n.content.includes(ask.id)))
    const delivered = got.find(n => n.content.includes(ask.id))!
    expect(delivered.meta.addressed).toBe('you')
    expect(delivered.content).toContain('Which port does the router listen on?')

    // the agent answers with the tool; the asker's wait returns it
    const result = await side.call('answer', { ask_id: ask.id, text: '8766' })
    expect(result.content[0]!.text).toContain('answer sent to oryx · codex')
    const answered = await waiting
    expect(answered.status === 'answered' && answered.answer).toMatchObject({ author: 'Ada', text: '8766', revision: 1 })
    // and the post shows what went back
    await until(() => server.messages.some(m => m.content.includes('sent to oryx · codex by Ada')))
  })
})
