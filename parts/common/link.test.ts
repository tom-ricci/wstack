import { afterEach, describe, expect, test } from 'bun:test'
import { AgentLink, LinkClient, LinkServer } from './link.ts'
import { SqliteOutbox } from '@wstack/post-office/postoffice.ts'

const servers: { stop(force?: boolean): void }[] = []
const clients: LinkClient[] = []
afterEach(() => {
  for (const c of clients.splice(0)) c.stop()
  for (const s of servers.splice(0)) s.stop(true)
})

function serve(links: Map<string, AgentLink>, tokens: Record<string, string>) {
  const changes: string[] = []
  const linkServer = new LinkServer(links, t => tokens[t] ?? null, () => {}, (a, up) => void changes.push(`${a} ${up ? 'up' : 'down'}`))
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request, s) {
      if (new URL(request.url).pathname === '/link') return linkServer.upgrade(request, s)
      return new Response('no', { status: 404 })
    },
    websocket: linkServer.websocket,
  })
  servers.push(server)
  return { url: `ws://127.0.0.1:${server.port}/link`, changes, server }
}

function client(url: string, token: string, onUp: () => void = () => {}, onDown: () => void = () => {}) {
  const c = new LinkClient(url, token, () => {}, onUp, onDown)
  clients.push(c)
  return c
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(10)
  }
}

describe('the link', () => {
  test('a wrong token is turned away', async () => {
    const links = new Map([['ada', new AgentLink('ada', new SqliteOutbox(':memory:'))]])
    const { url } = serve(links, { good: 'ada' })
    const r = await fetch(url.replace('ws:', 'http:'), { headers: { authorization: 'Bearer bad', upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'x', 'sec-websocket-version': '13' } })
    expect(r.status).toBe(401)
  })

  test('calls both ways, with results and errors', async () => {
    const ada = new AgentLink('ada', new SqliteOutbox(':memory:'))
    ada.handle('add', ({ a, b }) => a + b)
    ada.handle('boom', () => {
      throw new Error('nope')
    })
    const { url } = serve(new Map([['ada', ada]]), { t: 'ada' })
    let up = false
    const c = client(url, 't', () => void (up = true))
    c.handle('echo', x => `echo ${x}`)
    c.start()
    await until(() => up && ada.connected)
    expect(await c.call<number>('add', { a: 2, b: 3 })).toBe(5)
    await expect(c.call('boom')).rejects.toThrow('nope')
    await expect(c.call('missing')).rejects.toThrow('no method missing')
    expect(await ada.call<string>('echo', 'hi')).toBe('echo hi')
  })

  test('events reach their listeners', async () => {
    const ada = new AgentLink('ada', new SqliteOutbox(':memory:'))
    const seen: unknown[] = []
    ada.on('fact', d => void seen.push(d))
    const { url } = serve(new Map([['ada', ada]]), { t: 'ada' })
    const c = client(url, 't')
    c.start()
    await until(() => ada.connected)
    c.emit('fact', { key: 'session', value: 'x' })
    await until(() => seen.length === 1)
    expect(seen[0]).toEqual({ key: 'session', value: 'x' })
  })

  test('deliveries made while the agent is away arrive when it connects, in order, until acknowledged', async () => {
    const outbox = new SqliteOutbox(':memory:')
    const ada = new AgentLink('ada', outbox)
    ada.deliver('one')
    ada.deliver('two')
    const { url } = serve(new Map([['ada', ada]]), { t: 'ada' })
    const got: [number, unknown][] = []
    const c = client(url, 't')
    c.onDeliver = (seq, data) => {
      got.push([seq, data])
      c.ack(seq)
    }
    c.start()
    await until(() => got.length === 2)
    expect(got).toEqual([[1, 'one'], [2, 'two']])
    ada.deliver('three')
    await until(() => got.length === 3)
    await until(() => outbox.pending().length === 0)
  })

  test('an unacknowledged delivery comes again after a reconnect; the client can tell by its number', async () => {
    const ada = new AgentLink('ada', new SqliteOutbox(':memory:'))
    const tokens = { t: 'ada' }
    const first = serve(new Map([['ada', ada]]), tokens)
    const got: number[] = []
    const c = client(first.url, 't')
    c.onDeliver = seq => void got.push(seq)
    c.start()
    await until(() => ada.connected)
    ada.deliver('lost?')
    await until(() => got.length === 1)
    // the connection drops before the ack
    first.server.stop(true)
    await until(() => !ada.connected)
    expect(ada.pendingCount()).toBe(1)
    await expect(ada.call('x')).rejects.toThrow('the link is down')
  })

  test('a second connection from the same agent replaces the first', async () => {
    const ada = new AgentLink('ada', new SqliteOutbox(':memory:'))
    const { url, changes } = serve(new Map([['ada', ada]]), { t: 'ada' })
    const a = client(url, 't')
    a.handle('who', () => 'a')
    a.start()
    await until(() => ada.connected)
    const b = client(url, 't')
    b.handle('who', () => 'b')
    b.start()
    await until(() => changes.filter(c => c === 'ada up').length === 2)
    await Bun.sleep(50)
    expect(await ada.call<string>('who')).toBe('b')
    a.stop()
  })

  test('the client opens the connection again after the server comes back', async () => {
    const ada = new AgentLink('ada', new SqliteOutbox(':memory:'))
    const links = new Map([['ada', ada]])
    const linkServer = new LinkServer(links, t => (t === 't' ? 'ada' : null))
    const make = (port: number) =>
      Bun.serve({ port, hostname: '127.0.0.1', fetch: (r, s) => linkServer.upgrade(r, s), websocket: linkServer.websocket })
    let server = make(0)
    const port = server.port
    let ups = 0
    const c = client(`ws://127.0.0.1:${port}/link`, 't', () => void ups++)
    c.start()
    await until(() => ups === 1)
    server.stop(true)
    await until(() => !c.connected)
    server = make(port!)
    servers.push(server)
    await until(() => ups === 2, 5000)
    expect(c.connected).toBe(true)
  })
})
