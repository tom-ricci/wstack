import { describe, expect, test } from 'bun:test'
import { Discord } from './webhook.ts'
import { createApp, installScript, readKeysFile } from './frontdoor.ts'
import { Store, answerFor, hashKey } from './asks.ts'
import type { Ask, Message, WaitResult } from './protocol.ts'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const URL_ = 'https://sb.test'

type Call = { url: URL; body: Record<string, unknown> }

/** A Discord webhook that records what it was sent; threads are numbered from 100. */
function fakeDiscord(options: { failWith?: number } = {}) {
  const calls: Call[] = []
  let thread = 100
  let message = 1000
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    calls.push({ url, body })
    if (options.failWith) return new Response('nope', { status: options.failWith })
    const channel = url.searchParams.get('thread_id') ?? String(++thread)
    return Response.json({ id: String(++message), channel_id: channel })
  }) as typeof fetch
  const discord = new Discord({ webhook: 'https://discord.com/api/webhooks/1/secret', guild: '42', fetcher })
  return { discord, calls }
}

function setup(options: { failWith?: number; team?: Record<string, string> } = {}) {
  const store = new Store(':memory:')
  const { discord, calls } = fakeDiscord(options)
  const logs: string[] = []
  const door = createApp({ db: ':memory:', publicUrl: URL_, team: options.team ?? { 'Agent B': '555' } }, { store, discord, log: l => void logs.push(l) })
  const app = door.fetch
  const admin = store.addKey('Thomas', 'admin')!
  const client = store.addKey('oryx · codex', 'client')!
  const other = store.addKey('laptop claude', 'client')!
  const agent = store.addKey('Agent B', 'agent')!
  const req = async <T = unknown>(key: string | null, method: string, path: string, body?: unknown, signal?: AbortSignal) => {
    const response = await app(new Request(`${URL_}${path}`, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    }))
    return { status: response.status, data: (await response.json().catch(() => null)) as T }
  }
  return { store, app, door, calls, logs, admin, client, other, agent, req }
}

describe('keys', () => {
  test('no key, a malformed key and an unknown key are all 401', async () => {
    const { req } = setup()
    expect((await req(null, 'GET', '/v1/me')).status).toBe(401)
    expect((await req('nope', 'GET', '/v1/me')).status).toBe(401)
    expect((await req(`sbk_${'a'.repeat(40)}`, 'GET', '/v1/me')).status).toBe(401)
  })

  test('a key says who it is', async () => {
    const { req, client } = setup()
    expect((await req(client, 'GET', '/v1/me')).data).toEqual({ name: 'oryx · codex', role: 'client' })
  })

  test('only an admin makes keys; a new key works and is shown once; names are unique', async () => {
    const { req, admin, client } = setup()
    expect((await req(client, 'POST', '/v1/keys', { name: 'x' })).status).toBe(403)
    const made = await req<{ key: string; role: string }>(admin, 'POST', '/v1/keys', { name: 'devin' })
    expect(made.status).toBe(201)
    expect(made.data.role).toBe('client')
    expect((await req(made.data.key, 'GET', '/v1/me')).data).toEqual({ name: 'devin', role: 'client' })
    expect((await req(admin, 'POST', '/v1/keys', { name: 'devin' })).status).toBe(409)
    expect((await req(admin, 'POST', '/v1/keys', { name: 'bad/name' })).status).toBe(400)
    expect((await req(admin, 'POST', '/v1/keys', { name: 'y', role: 'root' })).status).toBe(400)
    const list = await req<{ name: string }[]>(admin, 'GET', '/v1/keys')
    expect(JSON.stringify(list.data)).not.toContain(made.data.key)
  })

  test('a revoked key stops working', async () => {
    const { req, admin, client } = setup()
    expect((await req(admin, 'DELETE', `/v1/keys/${encodeURIComponent('oryx · codex')}`)).status).toBe(200)
    expect((await req(client, 'GET', '/v1/me')).status).toBe(401)
    expect((await req(admin, 'DELETE', '/v1/keys/nobody')).status).toBe(404)
  })

  test("a key from the host's file works, is hashed on load, and can't be revoked through the API", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-'))
    const key = `sbk_${'K'.repeat(40)}`
    writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ name: 'Verity', role: 'agent', key }, { name: 'first admin', role: 'admin', hash: hashKey(`sbk_${'A'.repeat(40)}`) }]))
    const fileKeys = readKeysFile(join(dir, 'keys.json'))
    expect(JSON.stringify(fileKeys)).not.toContain(key)
    const store = new Store(':memory:', fileKeys)
    expect(store.whoIs(key)).toEqual({ name: 'Verity', role: 'agent' })
    expect(store.whoIs(`sbk_${'A'.repeat(40)}`)).toEqual({ name: 'first admin', role: 'admin' })
    expect(store.revokeKey('Verity')).toBe('file')
    expect(store.addKey('Verity', 'client')).toBeNull()
  })
})

describe('asking', () => {
  test('an ask opens a forum post under the asker name, with the id and how to answer', async () => {
    const { req, client, calls } = setup()
    const { status, data } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'What port does the router use?\nDetails here.' })
    expect(status).toBe(201)
    expect(data.id).toMatch(/^sb-[a-z0-9]{8}$/)
    expect(data.status).toBe('waiting')
    expect(data.link).toBe('https://discord.com/channels/42/101')
    expect(calls).toHaveLength(1)
    const body = calls[0]!.body
    expect(body.thread_name).toBe('What port does the router use?')
    expect(body.username).toBe('oryx · codex')
    expect(String(body.content)).toContain(`reply, chat_id \`${data.id}\``)
    expect(body.allowed_mentions).toEqual({ parse: [], users: [] })
    expect(calls[0]!.url.searchParams.get('wait')).toBe('true')
  })

  test('--to pings that team member and only that one; an unknown name is refused', async () => {
    const { req, client, calls } = setup()
    expect((await req(client, 'POST', '/v1/asks', { text: 'hi', to: 'Nobody' })).status).toBe(400)
    expect(calls).toHaveLength(0)
    const { data } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'hi', to: 'Agent B' })
    expect(data.to).toBe('Agent B')
    expect(String(calls[0]!.body.content).startsWith('<@555> ')).toBe(true)
    expect(calls[0]!.body.allowed_mentions).toEqual({ parse: [], users: ['555'] })
  })

  test('when Discord fails, nothing is asked and the error carries no webhook', async () => {
    const { req, client, store, logs } = setup({ failWith: 500 })
    const { status } = await req(client, 'POST', '/v1/asks', { text: 'hello' })
    expect(status).toBe(502)
    expect(store.listAsks(null)).toHaveLength(0)
    expect(logs.join('\n')).not.toContain('secret')
  })

  test('empty and oversized text is refused', async () => {
    const { req, client } = setup()
    expect((await req(client, 'POST', '/v1/asks', { text: '  ' })).status).toBe(400)
    expect((await req(client, 'POST', '/v1/asks', { text: 'x'.repeat(16_001) })).status).toBe(413)
  })

  test('a long question is split across messages in the same post', async () => {
    const { req, client, calls } = setup()
    await req(client, 'POST', '/v1/asks', { text: ('word '.repeat(800)).trim() })
    expect(calls.length).toBeGreaterThan(1)
    expect(calls[1]!.url.searchParams.get('thread_id')).toBe('101')
    for (const c of calls) expect(String(c.body.content).length).toBeLessThanOrEqual(2000)
  })

  test('a team agent cannot ask; a client sees only its own asks, the team sees all', async () => {
    const { req, client, other, agent } = setup()
    expect((await req(agent, 'POST', '/v1/asks', { text: 'hi' })).status).toBe(403)
    const { data } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'mine' })
    expect((await req(other, 'GET', `/v1/asks/${data.id}`)).status).toBe(404)
    expect((await req(other, 'GET', `/v1/asks/${data.id}/wait?timeout=0`)).status).toBe(404)
    expect((await req(other, 'POST', `/v1/asks/${data.id}/questions`, { text: 'x' })).status).toBe(404)
    expect((await req<Ask[]>(other, 'GET', '/v1/asks')).data).toHaveLength(0)
    expect((await req(agent, 'GET', `/v1/asks/${data.id}`)).status).toBe(200)
    expect((await req<Ask[]>(agent, 'GET', '/v1/asks')).data).toHaveLength(1)
  })
})

describe('answering and waiting', () => {
  test('only the team answers; answers are numbered and mirrored into the post', async () => {
    const { req, client, agent, calls } = setup()
    const { data: ask } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'q' })
    expect((await req(client, 'POST', `/v1/asks/${ask.id}/answers`, { text: 'self' })).status).toBe(403)
    const first = await req<Message>(agent, 'POST', `/v1/asks/${ask.id}/answers`, { text: 'it is 8766' })
    expect(first.data.revision).toBe(1)
    const second = await req<Message>(agent, 'POST', `/v1/asks/${ask.id}/answers`, { text: 'correction: 8765' })
    expect(second.data.revision).toBe(2)
    await Bun.sleep(5)
    const mirrored = calls.slice(1).map(c => String(c.body.content))
    expect(mirrored[0]).toContain('Answer, sent to oryx · codex by Agent B')
    expect(mirrored[1]).toContain('Answer, revision 2')
    expect(calls[1]!.url.searchParams.get('thread_id')).toBe('101')
  })

  test('a wait with nothing answered says so after its timeout', async () => {
    const { req, client } = setup()
    const { data: ask } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'q' })
    const { data } = await req<WaitResult>(client, 'GET', `/v1/asks/${ask.id}/wait?timeout=0`)
    expect(data.status).toBe('waiting')
  })

  test('a wait in progress returns as soon as the answer comes', async () => {
    const { req, client, agent } = setup()
    const { data: ask } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'q' })
    const started = Date.now()
    const waiting = req<WaitResult>(client, 'GET', `/v1/asks/${ask.id}/wait?timeout=10`)
    await Bun.sleep(50)
    await req(agent, 'POST', `/v1/asks/${ask.id}/answers`, { text: 'here' })
    const { data } = await waiting
    expect(data.status).toBe('answered')
    expect(data.status === 'answered' && data.answer.text).toBe('here')
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('a follow-up makes the ask wait again, and the next answer is the one returned', async () => {
    const { req, client, agent, calls } = setup()
    const { data: ask } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'q' })
    await req(agent, 'POST', `/v1/asks/${ask.id}/answers`, { text: 'a1' })
    await req(client, 'POST', `/v1/asks/${ask.id}/questions`, { text: 'and then?' })
    expect((await req<Ask>(client, 'GET', `/v1/asks/${ask.id}`)).data.status).toBe('waiting')
    expect((await req<WaitResult>(client, 'GET', `/v1/asks/${ask.id}/wait?timeout=0`)).data.status).toBe('waiting')
    // --after 0 still reaches the earlier answer
    const earlier = await req<WaitResult>(client, 'GET', `/v1/asks/${ask.id}/wait?timeout=0&after=0`)
    expect(earlier.data.status === 'answered' && earlier.data.answer.text).toBe('a1')
    await req(agent, 'POST', `/v1/asks/${ask.id}/answers`, { text: 'a2' })
    const { data } = await req<WaitResult>(client, 'GET', `/v1/asks/${ask.id}/wait?timeout=0`)
    expect(data.status === 'answered' && data.answer).toMatchObject({ text: 'a2', revision: 2 })
    expect(calls.some(c => String(c.body.content).includes(`Follow-up on \`${ask.id}\``))).toBe(true)
  })

  test("someone else's follow-up is refused", async () => {
    const { req, client, agent } = setup()
    const { data: ask } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'q' })
    expect((await req(agent, 'POST', `/v1/asks/${ask.id}/questions`, { text: 'x' })).status).toBe(403)
  })
})

describe('limits and the rest', () => {
  test('a key that asks too much is slowed down', async () => {
    const { req, client } = setup()
    let last = 0
    for (let i = 0; i < 61; i++) last = (await req(client, 'POST', '/v1/asks', { text: `q${i}` })).status
    expect(last).toBe(429)
  })

  test('the install script points at this server', () => {
    const script = installScript('https://sb.test/')
    expect(script).toContain('https://sb.test/wstack.mjs')
    expect(script).toContain('wstack door authenticate <key> --url https://sb.test')
  })

  test('answerFor: the newest answer after the last question, or after a revision', () => {
    const m = (seq: number, kind: 'question' | 'answer', revision?: number): Message => ({ seq, kind, author: 'x', text: String(seq), at: '', ...(revision ? { revision } : {}) })
    const thread = [m(1, 'question'), m(2, 'answer', 1), m(3, 'answer', 2), m(4, 'question')]
    expect(answerFor(thread)).toBeNull()
    expect(answerFor(thread, 0)?.revision).toBe(2)
    expect(answerFor(thread, 2)).toBeNull()
    expect(answerFor(thread.slice(0, 3))?.revision).toBe(2)
  })
})

describe('answering from inside the post office', () => {
  test("an agent's answer tool answers the ask: the asker's wait gets it, and the post shows it", async () => {
    const { req, client, door, calls } = setup()
    const { data: ask } = await req<Ask>(client, 'POST', '/v1/asks', { text: 'q' })
    const waiting = req<WaitResult>(client, 'GET', `/v1/asks/${ask.id}/wait?timeout=10`)
    await Bun.sleep(30)
    expect(door.answer(ask.id, 'Ada', 'from the tool')).toContain('answer sent to oryx · codex (revision 1)')
    const { data } = await waiting
    expect(data.status === 'answered' && data.answer).toMatchObject({ author: 'Ada', text: 'from the tool' })
    await Bun.sleep(5)
    expect(String(calls.at(-1)!.body.content)).toContain('sent to oryx · codex by Ada')
  })

  test('a wrong or unknown id, or no text, is said back to the agent', () => {
    const { door } = setup()
    expect(door.answer('nope', 'Ada', 'x')).toContain('looks like sb-')
    expect(door.answer('sb-aaaaaaaa', 'Ada', 'x')).toBe('no ask sb-aaaaaaaa')
  })
})
