import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Lines } from '@wstack/post-office/lines.ts'
import { createApp } from './frontdoor.ts'
import { followKeysFiles, Keys, hashKey, newKey, readKeysFile } from './keys.ts'
import type { Line } from './protocol.ts'

// the door in front of a post office's lines (no agents' sessions here: what an agent writes is
// written straight on the line, as its mailbox would)
function door(fileKeys: { name: string; hash: string }[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'door-'))
  const lines = new Lines({ db: join(dir, 'lines.sqlite'), reactions: { seen: '👀', done: '✅', noted: '👍', parked: '💤' } })
  lines.setAgents(() => [{ id: 'ada', name: 'Ada', botId: 'botA' }])
  const keys = new Keys(join(dir, 'keys.sqlite'), fileKeys)
  let clock = 0
  const app = createApp(
    { db: '', publicUrl: 'http://door.test' },
    {
      keys,
      now: () => clock,
      log: () => {},
      postOffice: {
        url: 'http://po',
        token: 'door-token',
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const req = new Request(input, init)
          const program = req.headers.get('authorization') === 'Bearer door-token' ? 'front-door' : null
          return (await lines.fetch(req, program)) ?? new Response('{}', { status: 404 })
        }) as typeof fetch,
      },
    },
  )
  const as = (key: string) => async (method: string, path: string, body?: object) => {
    const r = await app.fetch(new Request(`http://door.test${path}`, { method, headers: { authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined }))
    return { status: r.status, body: (await r.json()) as any }
  }
  return { app, lines, keys, as, tick: (ms: number) => (clock += ms) }
}

describe('the front door', () => {
  test('a caller opens a line, the agent answers on it, and the caller reads the answer', async () => {
    const { keys, lines, as } = door()
    const laptop = as(keys.add('laptop claude'))
    expect((await laptop('GET', '/v1/me')).body).toEqual({ name: 'laptop claude' })
    expect((await laptop('GET', '/v1/agents')).body.agents).toEqual([{ id: 'ada', name: 'Ada' }])

    const opened = await laptop('POST', '/v1/lines', { to: 'Ada', text: 'Which port does the router listen on?' })
    expect(opened.status).toBe(201)
    const line = opened.body as Line
    expect(line).toMatchObject({ caller: 'laptop claude', agentName: 'Ada', status: 'waiting' })

    const waiting = laptop('GET', `/v1/lines/${line.id}?after=${line.cursor}&timeout=10`)
    lines.agentWrites('ada', line.id, '8766.')
    const answered = (await waiting).body as Line
    expect(answered.status).toBe('answered')
    expect(answered.messages).toEqual([expect.objectContaining({ from: 'agent', author: 'Ada', text: '8766.' })])

    // and the inbox has it
    const inbox = (await laptop('GET', '/v1/lines')).body
    expect(inbox.lines.map((l: Line) => l.id)).toEqual([line.id])
  })

  test("a key is its caller's: another caller's lines are not there for it", async () => {
    const { keys, as } = door()
    const a = as(keys.add('a'))
    const b = as(keys.add('b'))
    const line = (await a('POST', '/v1/lines', { to: 'ada', text: 'hello' })).body as Line
    expect((await b('GET', `/v1/lines/${line.id}`)).status).toBe(404)
    expect((await b('POST', `/v1/lines/${line.id}`, { text: 'me too' })).status).toBe(404)
    expect((await a('POST', `/v1/lines/${line.id}`, { text: 'and again' })).status).toBe(201)
    expect((await as(newKey())('GET', '/v1/lines')).status).toBe(401)
    expect((await as('nonsense')('GET', '/v1/me')).status).toBe(401)
  })

  test('keys: made here and revoked, or handed in by the host, by key or by hash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keys-'))
    const plain = newKey()
    const hashed = newKey()
    writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ name: 'from sops', key: plain }, { name: 'hashed', hash: hashKey(hashed) }]))
    const { keys, as } = door(readKeysFile(join(dir, 'keys.json')))
    expect((await as(plain)('GET', '/v1/me')).body).toEqual({ name: 'from sops' })
    expect((await as(hashed)('GET', '/v1/me')).body).toEqual({ name: 'hashed' })
    expect(keys.revoke('from sops')).toBe('file')
    expect(() => keys.add('from sops')).toThrow(/has a key already/)

    const made = keys.add('laptop')
    expect(keys.list().map(k => [k.name, k.source])).toEqual([['from sops', 'file'], ['hashed', 'file'], ['laptop', 'api']])
    expect(keys.revoke('laptop')).toBe('revoked')
    expect((await as(made)('GET', '/v1/me')).status).toBe(401)
  })

  test('a changed keys file is read again: new keys work, dropped ones stop, and a broken file changes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'door-'))
    const [chart, secret] = [join(dir, 'chart.json'), join(dir, 'secret.json')]
    const [a, b, c] = [newKey(), newKey(), newKey()]
    const { keys, as } = door()
    const made = keys.add('made here')
    writeFileSync(chart, '[]')
    writeFileSync(secret, JSON.stringify([{ name: 'a', key: a }]))
    const said: string[] = []
    const look = followKeysFiles([chart, secret], keys, l => said.push(l))
    const works = async () => (await Promise.all([a, b, c, made].map(async k => (await as(k)('GET', '/v1/me')).status === 200)))
    expect(await works()).toEqual([true, false, false, true])
    look()
    expect(said).toEqual([])

    writeFileSync(chart, JSON.stringify([{ name: 'b', hash: hashKey(b) }, { name: 'c', hash: hashKey(c) }]))
    writeFileSync(secret, '[]')
    look()
    expect(await works()).toEqual([false, true, true, true])
    expect(said).toEqual(['the keys files changed: 2 keys from them now'])

    writeFileSync(chart, '[{ "name": "b"')
    look()
    look()
    expect(await works()).toEqual([false, true, true, true])
    expect(said).toHaveLength(2)
    expect(said[1]).toContain("can't be used, so the keys from before stay")
    // the hash of something too short to be a key opens nothing
    writeFileSync(chart, JSON.stringify([{ name: 'short', hash: hashKey('sbk_') }]))
    look()
    expect((await as('sbk_')('GET', '/v1/me')).status).toBe(401)
    // at the start a bad file is an error
    writeFileSync(chart, '[{ "name": "b"')
    expect(() => followKeysFiles([chart], keys, () => {})).toThrow()
  })

  test('the limits: 60 messages an hour per key', async () => {
    const { keys, as, tick } = door()
    const a = as(keys.add('busy'))
    const line = (await a('POST', '/v1/lines', { to: 'ada', text: '1' })).body as Line
    for (let i = 2; i <= 60; i++) expect((await a('POST', `/v1/lines/${line.id}`, { text: String(i) })).status).toBe(201)
    expect((await a('POST', `/v1/lines/${line.id}`, { text: '61' })).status).toBe(429)
    tick(60_000)
    expect((await a('POST', `/v1/lines/${line.id}`, { text: 'a minute later' })).status).toBe(201)
  })

  test("a computer's key is of another kind: it opens the computer's calls, and no line", async () => {
    const { keys, as } = door()
    const [person, computer] = [as(keys.add('maple')), as(keys.add('maple', 'computer'))]
    expect((await computer('GET', '/v1/computer/me')).body).toEqual({ name: 'maple' })
    for (const path of ['/v1/me', '/v1/lines', '/v1/agents']) expect((await computer('GET', path)).status).toBe(401)
    for (const path of ['/v1/computer/me', '/v1/computer/work']) expect((await person('GET', path)).status).toBe(401)
    expect(() => keys.add('maple', 'computer')).toThrow(/has a key already/)
    expect(keys.list().map(k => [k.name, k.kind])).toEqual([['maple', 'caller'], ['maple', 'computer']])
    // each is revoked by itself
    expect(keys.revoke('maple', 'computer')).toBe('revoked')
    expect((await computer('GET', '/v1/computer/me')).status).toBe(401)
    expect((await person('GET', '/v1/me')).status).toBe(200)
    // from the host: by its key, or by its hash with the kind said
    const dir = mkdtempSync(join(tmpdir(), 'keys-'))
    const [a, b] = [newKey('computer'), newKey('computer')]
    writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ name: 'a', key: a }, { name: 'b', hash: hashKey(b), kind: 'computer' }]))
    keys.setFileKeys(readKeysFile(join(dir, 'keys.json')))
    expect([keys.whoIs(a, 'computer'), keys.whoIs(b, 'computer'), keys.whoIs(a), keys.whoIs(b)]).toEqual(['a', 'b', null, null])
    // a hash whose kind isn't said is a caller's, and a computer's key is then nobody's
    keys.setFileKeys([{ name: 'b', hash: hashKey(b) }])
    expect([keys.whoIs(b, 'computer'), keys.whoIs(b)]).toEqual([null, null])
  })

  test('the install script and the client are handed out without a key', async () => {
    const { app } = door()
    const script = await (await app.fetch(new Request('http://door.test/install.sh'))).text()
    expect(script).toContain('http://door.test/wstack.mjs')
    expect((await app.fetch(new Request('http://door.test/healthz'))).status).toBe(200)
  })
})
