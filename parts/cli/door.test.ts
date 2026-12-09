import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main, parse } from './door.ts'
import { createApp } from '@wstack/front-door/frontdoor.ts'
import { Keys } from '@wstack/front-door/keys.ts'
import { Lines } from '@wstack/post-office/lines.ts'

// a real door on a free port, in front of a post office's lines (no sessions: the agent's words
// are written straight on its line)
const dir = mkdtempSync(join(tmpdir(), 'wstack-door-'))
const lines = new Lines({ db: join(dir, 'lines.sqlite'), reactions: { seen: '👀', done: '✅', noted: '👍', parked: '💤' } })
lines.setAgents(() => [{ id: 'agent-b', name: 'Agent B', botId: '1' }])
const keys = new Keys(join(dir, 'keys.sqlite'))
const clientKey = keys.add('laptop · codex')
let server: ReturnType<typeof Bun.serve>
let url = ''

beforeAll(() => {
  const postOffice = {
    url: 'http://po',
    token: 't',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => (await lines.fetch(new Request(input, init), 'front-door'))!) as typeof fetch,
  }
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: createApp({ db: '', publicUrl: 'http://x' }, { keys, postOffice, log: () => {} }).fetch })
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

/** The agent's side: what it writes on the line, once the caller's message is there. */
function agentSays(text: string, after = 50) {
  setTimeout(() => {
    const line = lines.all(1)[0]!
    lines.agentWrites('agent-b', line.id, text)
  }, after)
}

describe('the front door verbs', () => {
  test('parse: flags with values, --x=y, bare flags and --', () => {
    expect(parse(['ask', '--to', 'Agent B', '--wait', 'hello', 'there'])).toEqual({ words: ['ask', 'hello', 'there'], flags: { to: 'Agent B', wait: true } })
    expect(parse(['wait', 'line-aaaaaaaa', '--timeout=5', '--json'])).toEqual({ words: ['wait', 'line-aaaaaaaa'], flags: { timeout: '5', json: true } })
    expect(parse(['ask', '--', '--not-a-flag'])).toEqual({ words: ['ask', '--not-a-flag'], flags: {} })
  })

  test('authenticate checks the key, then saves it readable only by you', async () => {
    expect((await run('authenticate', `sbk_${'z'.repeat(40)}`, '--url', url)).code).toBe(1)
    const { code, out } = await run('authenticate', clientKey, '--url', url)
    expect(code).toBe(0)
    expect(out).toContain('you are laptop · codex')
    const path = process.env.WSTACK_DOOR_CONFIG!
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ url, key: clientKey })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect((await run('whoami')).out).toContain('laptop · codex')
    expect((await run('agents')).out).toBe('Agent B (agent-b)')
  })

  test('without a key it says how to get one', async () => {
    expect((await run('ask', '--to', 'Agent B', 'hi')).code).toBe(1)
  })

  test('ask --wait opens a line and shows what the agent says; then more on the same line', async () => {
    process.env.WSTACK_DOOR_URL = url
    process.env.WSTACK_DOOR_KEY = clientKey
    agentSays('8766.')
    const first = await run('ask', '--to', 'Agent B', '--wait', '--timeout', '10', 'Which port does the router listen on?')
    expect(first.code).toBe(0)
    expect(first.out).toMatch(/^opened line-[a-z0-9]{8} to Agent B; waiting/)
    expect(first.out).toContain('Agent B:\n8766.')
    const id = /line-[a-z0-9]{8}/.exec(first.out)![0]

    // nothing new yet: exit 3
    expect((await run('wait', id, '--timeout', '0')).code).toBe(3)
    expect((await run('ask', id, 'And the manager?')).out).toContain(`written on ${id}`)
    agentSays('8765.')
    const second = await run('wait', id, '--timeout', '10')
    expect(second.code).toBe(0)
    expect(second.out).toContain('8765.')
    expect(second.out).not.toContain('8766.')

    // the inbox has only what came after it last looked
    agentSays('One more thing: both are on the router network only.', 0)
    await Bun.sleep(30)
    const inbox = await run('inbox')
    expect(inbox.out).toContain('One more thing')
    expect((await run('inbox')).out).toBe('nothing new')

    const shown = await run('show', id)
    expect(shown.out).toContain('you:\nWhich port does the router listen on?')
    expect(shown.out).toContain('Agent B:\n8765.')
  })

  test('a bad command or a missing id is a usage error (exit 2)', async () => {
    expect((await run('frobnicate')).code).toBe(2)
    expect((await run('wait', 'nope')).code).toBe(2)
    expect((await run('ask', 'no --to')).code).toBe(2)
    expect((await run()).code).toBe(2)
  })
})
