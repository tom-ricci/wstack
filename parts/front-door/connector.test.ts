import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Lines } from '@wstack/post-office/lines.ts'
import { createApp } from './frontdoor.ts'
import { Keys } from './keys.ts'

const open: { stop(force?: boolean): unknown }[] = []
afterEach(() => { for (const s of open.splice(0)) s.stop(true) })

/** The connector's port in front of a post office's lines, over HTTP, with an MCP client for a key. */
function office() {
  const dir = mkdtempSync(join(tmpdir(), 'connector-'))
  const lines = new Lines({ db: join(dir, 'lines.sqlite'), reactions: { seen: '👀', done: '✅', noted: '👍', parked: '💤' } })
  lines.setAgents(() => [{ id: 'ada', name: 'Ada', botId: 'botA' }, { id: 'bo', name: 'Bo', botId: 'botB' }])
  const keys = new Keys(join(dir, 'keys.sqlite'))
  const postOffice = (async (input: string | URL | Request, init?: RequestInit) => (await lines.fetch(new Request(input, init), 'front-door'))!) as typeof fetch
  const app = createApp({ db: '', publicUrl: 'http://door.test', connector: { publicUrl: 'https://connect.test' } }, { keys, log: () => {}, postOffice: { url: 'http://po', token: 't', fetch: postOffice } })
  const server = Bun.serve({ port: 0, fetch: app.connect })
  open.push(server)
  const url = new URL(`http://localhost:${server.port}/mcp`)

  const as = async (name: string) => {
    const client = new Client({ name: 'an app', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${keys.add(name)}` } } }))
    const use = async (tool: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name: tool, arguments: args })) as { content: { text: string }[]; isError?: boolean }
      return { text: r.content[0]!.text, error: r.isError ?? false }
    }
    return { client, use }
  }
  return { lines, keys, app, url, as }
}

const idIn = (text: string) => /line-[a-z0-9]{8}/.exec(text)![0]

describe('the connector', () => {
  test('an app sends a message, and reads the answer once it is there', async () => {
    const { lines, as } = office()
    const { client, use } = await as('Claude app')
    expect(client.getInstructions()!.slice(0, 512)).toContain('check_messages')
    expect((await use('list_agents')).text).toBe('Ada\nBo')

    const sent = await use('send_message', { to: 'ada', text: 'Is the build green?' })
    expect(sent.text).toContain('Sent to Ada')
    const id = idIn(sent.text)
    expect(lines.line(id)).toMatchObject({ caller: 'Claude app', agent: 'ada' })

    // nothing yet, but the line is there to ask about
    const before = (await use('check_messages')).text
    expect(before).toStartWith('Nothing new.')
    expect(before).toContain(`${id} with Ada (waiting: the agent has not taken it up yet)`)

    lines.agentWrites('ada', id, 'Yes, since noon.')
    expect((await use('check_messages')).text.split('===')[0]).toContain('Yes, since noon.')
    // once read, it isn't new; the overview still has it
    const after = (await use('check_messages')).text
    expect(after).toStartWith('Nothing new.')
    expect(after).toContain('Ada: Yes, since noon.')

    await use('send_message', { line: id, text: 'Thanks. And the docs?' })
    const whole = (await use('read_line', { line: id })).text
    expect(whole.indexOf('Is the build green?')).toBeLessThan(whole.indexOf('Yes, since noon.'))
    expect(whole).toContain('And the docs?')
  })

  test('it waits for an answer when asked to, past what was read already', async () => {
    const { lines, as } = office()
    const { use } = await as('Claude app')
    const id = idIn((await use('send_message', { to: 'Ada', text: 'one' })).text)
    lines.agentWrites('ada', id, 'first answer')
    await use('read_line', { line: id })

    // the inbox hasn't told of it, but it was read on the line: not new, so the wait goes on
    const checking = use('check_messages', { wait_seconds: 20 })
    await Bun.sleep(50)
    lines.agentWrites('ada', id, 'second answer')
    const fresh = (await checking).text.split('===')[0]!
    expect(fresh).toContain('second answer')
    expect(fresh).not.toContain('first answer')

    const reading = use('read_line', { line: id, wait_seconds: 20 })
    await Bun.sleep(50)
    lines.agentWrites('ada', id, 'third answer')
    expect((await reading).text).toContain('third answer')
  })

  test('a mark without words is news too', async () => {
    const { lines, as } = office()
    const { use } = await as('Claude app')
    const id = idIn((await use('send_message', { to: 'Bo', text: 'fyi: done here' })).text)
    lines.react('bo', `lm-${lines.rows(id)[0]!.seq}`, '👍', true)
    expect((await use('check_messages')).text).toContain('marked as needing no reply')
  })

  test("each app sees its own lines only, and a mistake is the model's to mend", async () => {
    const { as } = office()
    const claude = await as('Claude app')
    const other = await as('ChatGPT')
    const id = idIn((await claude.use('send_message', { to: 'Ada', text: 'between us' })).text)
    expect((await other.use('check_messages')).text).toContain('No lines yet')
    expect(await other.use('read_line', { line: id })).toEqual({ text: `no line ${id}`, error: true })
    expect(await other.use('send_message', { line: id, text: 'hi' })).toMatchObject({ error: true })
    expect((await other.use('send_message', { to: 'Zed', text: 'hi' })).text).toContain('the agents are Ada, Bo')
    expect(await other.use('send_message', { text: 'hi' })).toMatchObject({ error: true })
    expect(await other.use('read_line', { line: '../agents' })).toMatchObject({ error: true })
    expect(await other.use('toString')).toMatchObject({ error: true })
  })

  test('a long line is cut at its old end', async () => {
    const { lines, as } = office()
    const { use } = await as('Claude app')
    const id = idIn((await use('send_message', { to: 'Ada', text: 'the first' })).text)
    for (let i = 0; i < 4; i++) lines.agentWrites('ada', id, `${i} ${'x'.repeat(14_000)}`)
    const text = (await use('read_line', { line: id })).text
    expect(text.length).toBeLessThan(41_000)
    expect(text).toContain('(3 older messages left out)')
    expect(text).toContain('3 xxx')
  })

  test("only a caller's key gets in, messages have their hourly limit, and nothing else of the door is there", async () => {
    const { keys, app, url, as } = office()
    const post = (key?: string) => app.connect(new Request(url, { method: 'POST', headers: key ? { authorization: `Bearer ${key}` } : {}, body: '{}' }))
    for (const key of [undefined, 'sbk_nope', keys.add('maple', 'computer')]) {
      const r = await post(key)
      expect(r.status).toBe(401)
      expect(r.headers.get('www-authenticate')).toStartWith('Bearer')
    }
    const key = keys.add('laptop')
    for (const path of ['/v1/me', '/v1/computer/me', '/v1/agents', '/install.sh', '/wstack.mjs', '/', '/mcp/x']) {
      expect((await app.connect(new Request(new URL(path, url), { headers: { authorization: `Bearer ${key}` } }))).status).toBe(404)
    }
    expect((await app.connect(new Request(url, { headers: { authorization: `Bearer ${key}` } }))).status).toBe(405)
    // and the API's port has no connector
    expect((await app.fetch(new Request(url, { method: 'POST', headers: { authorization: `Bearer ${key}` } }))).status).toBe(404)

    const { use } = await as('busy app')
    let refused = 0
    for (let i = 0; i < 61; i++) if ((await use('send_message', { to: 'Ada', text: `${i}` })).error) refused++
    expect(refused).toBe(1)
  })
})
