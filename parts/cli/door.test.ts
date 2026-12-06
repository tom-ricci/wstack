import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main, parse } from './door.ts'
import { createApp } from '@wstack/front-door/frontdoor.ts'
import { Store } from '@wstack/front-door/asks.ts'

// a real server on a free port, without Discord
const store = new Store(':memory:')
const adminKey = store.addKey('Thomas', 'admin')!
const clientKey = store.addKey('oryx · codex', 'client')!
const agentKey = store.addKey('Agent B', 'agent')!
let server: ReturnType<typeof Bun.serve>
let url = ''

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: createApp({ db: ':memory:', publicUrl: 'http://x', team: { 'Agent B': '1' } }, { store, log: () => {} }).fetch })
  url = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))

beforeEach(() => {
  process.env.WSTACK_DOOR_CONFIG = join(mkdtempSync(join(tmpdir(), 'wstack-cli-')), 'wstack', 'door.json')
  delete process.env.WSTACK_DOOR_URL
  delete process.env.WSTACK_DOOR_KEY
  delete process.env.WSTACK_DOOR_KEY_FILE
})

async function run(...argv: string[]) {
  const out: string[] = []
  const code = await main(argv, s => void out.push(s))
  return { code, out: out.join('\n') }
}

describe('the front door verbs', () => {
  test('parse: flags with values, --x=y, bare flags and --', () => {
    expect(parse(['ask', '--to', 'Agent B', '--wait', 'hello', 'there'])).toEqual({ words: ['ask', 'hello', 'there'], flags: { to: 'Agent B', wait: true } })
    expect(parse(['wait', 'sb-aaaaaaaa', '--timeout=5', '--json'])).toEqual({ words: ['wait', 'sb-aaaaaaaa'], flags: { timeout: '5', json: true } })
    expect(parse(['ask', '--', '--not-a-flag'])).toEqual({ words: ['ask', '--not-a-flag'], flags: {} })
  })

  test('authenticate checks the key, then saves it readable only by you', async () => {
    expect((await run('authenticate', `sbk_${'z'.repeat(40)}`, '--url', url)).code).toBe(1)
    const { code, out } = await run('authenticate', clientKey, '--url', url)
    expect(code).toBe(0)
    expect(out).toContain('you are oryx · codex (client)')
    const path = process.env.WSTACK_DOOR_CONFIG!
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ url, key: clientKey })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect((await run('whoami')).out).toContain('oryx · codex (client)')
  })

  test('without a key it says how to get one', async () => {
    const { code } = await run('ask', 'hi')
    expect(code).toBe(1)
  })

  test('ask --wait gets the answer the team sends; a follow-up and a revision work too', async () => {
    process.env.WSTACK_DOOR_URL = url
    process.env.WSTACK_DOOR_KEY = clientKey
    const asking = run('ask', '--wait', '--timeout', '10', 'what', 'is', 'up?')
    // the team side: find the ask and answer it with the CLI, as an agent would
    let id = ''
    for (let i = 0; i < 50 && !id; i++) {
      await Bun.sleep(20)
      id = store.listAsks(null)[0]?.id ?? ''
    }
    expect(id).toMatch(/^sb-/)
    process.env.WSTACK_DOOR_KEY = agentKey
    expect((await run('answer', id, 'all', 'good')).code).toBe(0)
    process.env.WSTACK_DOOR_KEY = clientKey
    const { code, out } = await asking
    expect(code).toBe(0)
    expect(out).toContain('Answer from Agent B (revision 1')
    expect(out).toContain('all good')

    expect((await run('ask', id, 'and', 'then?')).out).toContain(`follow-up sent on ${id}`)
    const waiting = await run('wait', id, '--timeout', '0')
    expect(waiting.code).toBe(3)
    expect(waiting.out).toContain('no answer yet')
    expect((await run('wait', id, '--timeout', '0', '--after', '0')).out).toContain('all good')

    const shown = await run('show', id)
    expect(shown.out).toContain('oryx · codex asked:\nwhat is up?')
    expect(shown.out).toContain('Agent B answered (revision 1):\nall good')
    expect((await run('list')).out).toContain(id)
    const json = JSON.parse((await run('show', id, '--json')).out)
    expect(json.messages).toHaveLength(3)
  })

  test('an admin makes a key that then authenticates', async () => {
    process.env.WSTACK_DOOR_URL = url
    process.env.WSTACK_DOOR_KEY = adminKey
    const { out } = await run('keys', 'add', 'grok', 'cli', '--role', 'client')
    const key = out.match(/sbk_[A-Za-z0-9]{40}/)?.[0]
    expect(key).toBeDefined()
    expect(out).toContain('key for grok cli (client)')
    delete process.env.WSTACK_DOOR_KEY
    expect((await run('authenticate', key!)).out).toContain('grok cli (client)')
    process.env.WSTACK_DOOR_KEY = adminKey
    expect((await run('keys', 'revoke', 'grok', 'cli')).code).toBe(0)
    expect((await run('keys', 'list')).out).not.toContain('grok cli')
  })

  test('a bad command or a missing id is a usage error (exit 2)', async () => {
    expect((await run('frobnicate')).code).toBe(2)
    expect((await run('wait', 'nope')).code).toBe(2)
    expect((await run()).code).toBe(2)
  })
})
