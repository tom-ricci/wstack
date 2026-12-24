import { describe, expect, test } from 'bun:test'
import { statusTable, type Kube } from './admin.ts'
import { main, parse } from './wstack.ts'

/** kubectl, faked: each call is kept, and the manager's admin socket answers from `answers` by path. */
function fakeKube(answers: Record<string, unknown | ((body: any) => unknown)> = {}, codes: Record<string, number> = {}) {
  const calls: string[] = []
  const kube: Kube = {
    async run(args, options = {}) {
      calls.push(`${options.inherit ? '(through) ' : ''}${args.join(' ')}`)
      const at = args.findIndex(a => a.endsWith('/admin-call.ts'))
      if (at >= 0) {
        const [, path, body] = args.slice(at + 1)
        const answer = answers[path!]
        const data = typeof answer === 'function' ? answer(body ? JSON.parse(body) : undefined) : (answer ?? { error: `no ${path}` })
        return { code: answer === undefined ? 1 : 0, stdout: JSON.stringify(data), stderr: '' }
      }
      const key = args.find(a => ['logs', 'wait', 'restore', 'list'].includes(a)) ?? ''
      return { code: codes[key] ?? 0, stdout: '', stderr: '' }
    },
  }
  return { kube, calls }
}

async function run(argv: string[], kube: Kube, answers: string[] = []) {
  const out: string[] = []
  const asked: string[] = []
  const code = await main(argv, { kube, print: s => void out.push(s), ask: async q => (asked.push(q), answers.shift() ?? '') })
  return { code, out: out.join('\n'), asked }
}

const EXEC = '-n wstack exec deploy/manager -c manager -- bun /opt/wstack/parts/post-office/admin-call.ts'

describe('the wstack CLI, for admins', () => {
  test('parse: values, short flags and --', () => {
    expect(parse(['ada', '-n', 'crew', '-f', '--lines', '20', '--json'])).toEqual({ words: ['ada'], flags: { namespace: 'crew', f: true, lines: '20', json: true } })
    expect(parse(['ada', '--', '--not-a-flag'])).toEqual({ words: ['ada', '--not-a-flag'], flags: {} })
  })

  test("status asks the manager's admin socket through kubectl exec, and shows a table", async () => {
    const { kube, calls } = fakeKube({
      '/status': [
        { id: 'ada', name: 'Ada', running: true, lastReport: null, freshStarts: 0, mailbox: { linked: true, parked: false, open: 2, session: 'working' } },
        { id: 'bo', name: 'Bo', running: false, lastReport: null, freshStarts: 1 },
      ],
    })
    const { code, out } = await run(['status', '-n', 'crew', '--context', 'home'], kube)
    expect(code).toBe(0)
    expect(calls).toEqual(['--context home -n crew exec deploy/manager -c manager -- bun /opt/wstack/parts/post-office/admin-call.ts GET /status'])
    expect(out).toBe(['ID   NAME  POD      LINK  SESSION  OPEN  NOTES', 'ada  Ada   running  up    working  2', 'bo   Bo    stopped  -     -        -     1 fresh this hour'].join('\n'))
  })

  test('restart, fresh, stop and start one agent or all', async () => {
    const { kube, calls } = fakeKube({
      '/restart': { action: 'restarted' },
      '/fresh': (b: any) => ({ action: `started afresh (${b.reason})` }),
      '/stop-all': { action: 'stopped', stopped: ['Ada', 'Bo'] },
      '/start': { action: 'unknown agent' },
    })
    expect((await run(['restart', 'ada'], kube)).out).toBe('ada: restarted')
    expect((await run(['fresh', 'ada', '--reason', 'stuck'], kube)).out).toBe('ada: started afresh (stuck)')
    expect((await run(['stop', 'all'], kube)).out).toBe('stopped: Ada, Bo')
    expect((await run(['start', 'nobody'], kube)).code).toBe(1)
    expect(calls).toEqual([
      `${EXEC} POST /restart {"agent":"ada"}`,
      `${EXEC} POST /fresh {"agent":"ada","reason":"stuck"}`,
      `${EXEC} POST /stop-all`,
      `${EXEC} POST /start {"agent":"nobody"}`,
    ])
  })

  test("logs are the agent's pod's, followed with -f", async () => {
    const { kube, calls } = fakeKube()
    expect((await run(['logs', 'ada', '-f'], kube)).code).toBe(0)
    expect((await run(['logs', 'bo', '--lines', '20'], kube)).code).toBe(0)
    expect(calls).toEqual(['(through) -n wstack logs agent-ada-0 -c agent --tail 100 -f', '(through) -n wstack logs agent-bo-0 -c agent --tail 20'])
  })

  test("say hands the agent's session a message, from admin unless told", async () => {
    const { kube, calls } = fakeKube({ '/tell': (b: any) => ({ action: 'sent', seq: 4, delivered: b.agent === 'ada' }) })
    expect((await run(['say', 'ada', 'check', 'the', 'backups'], kube)).out).toBe('sent to ada as #4')
    expect((await run(['say', 'bo', 'hi', '--from', 'sam'], kube)).out).toBe('sent to bo as #4 (kept until the agent is back)')
    expect((await run(['say', 'bo'], kube)).code).toBe(2)
    expect(calls).toEqual([`${EXEC} POST /tell {"agent":"ada","text":"check the backups","from":"admin"}`, `${EXEC} POST /tell {"agent":"bo","text":"hi","from":"sam"}`])
  })

  test('login: the link, then the code, again if it was mistyped', async () => {
    const { kube, calls } = fakeKube({
      '/login': { action: 'waiting for the code', name: 'Ada', url: 'https://claude.example/oauth/authorize?x' },
      '/login/code': (b: any) =>
        b.code === 'good' ? { action: 'signed in', ok: true, message: 'Login successful.' } : { action: 'not signed in', ok: false, message: 'Invalid code; try the code again, or start again' },
    })
    const { code, out, asked } = await run(['login', 'ada'], kube, ['typo', 'good'])
    expect(code).toBe(0)
    expect(out).toContain('https://claude.example/oauth/authorize?x')
    expect(out).toContain('Invalid code')
    expect(out).toContain('ada is signed in (Login successful.)')
    expect(asked).toEqual(['code: ', 'code: '])
    expect(calls.slice(1)).toEqual([`${EXEC} POST /login/code {"agent":"ada","code":"typo"}`, `${EXEC} POST /login/code {"agent":"ada","code":"good"}`])
  })

  test("login, for a Codex agent: the link and the code to type there, then enter until it's done", async () => {
    let asks = 0
    const { kube, calls } = fakeKube({
      '/login': { action: 'waiting for the code to be entered', name: 'Hal', url: 'https://auth.openai.com/codex/device', code: 'WQ4H-35VUX' },
      '/login/code': () =>
        ++asks > 1 ? { action: 'signed in', ok: true, message: 'signed in with ChatGPT', pairing: { code: 'K7QP-2M9X', device: 'agent-hal-0' } } : { action: 'not signed in', ok: false, message: 'not signed in yet: enter the code on the page, then try again' },
    })
    const { code, out } = await run(['login', 'hal'], kube, ['', ''])
    expect(code).toBe(0)
    expect(out).toContain('https://auth.openai.com/codex/device')
    expect(out).toContain('WQ4H-35VUX')
    expect(out).toContain('not signed in yet')
    expect(out).toContain('hal is signed in (signed in with ChatGPT)')
    expect(out).toContain('K7QP-2M9X')
    expect(calls.slice(1)).toEqual([`${EXEC} POST /login/code {"agent":"hal","code":""}`, `${EXEC} POST /login/code {"agent":"hal","code":""}`])
  })

  test("a manager's error is said, with exit 1", async () => {
    const { kube } = fakeKube({ '/login': undefined })
    expect((await run(['login', 'bo'], kube)).code).toBe(1)
  })

  test("desktop: a link that opens it, or why there's none", async () => {
    const url = 'https://desktop-ada.example.com/#token=ff&scope=control'
    const { kube, calls } = fakeKube({ '/desktop': { action: 'desktop link', name: 'Ada', url, expiresAt: 1_800_000_600_000 } })
    const { code, out } = await run(['desktop', 'ada'], kube)
    expect(code).toBe(0)
    expect(out).toContain("opens Ada's desktop until")
    expect(out).toContain(url)
    expect(calls).toEqual([`${EXEC} POST /desktop {"agent":"ada"}`])
    const none = await run(['desktop', 'zed'], fakeKube({ '/desktop': { action: 'unknown agent' } }).kube)
    expect(none.code).toBe(1)
  })

  test("pair: a code for the ChatGPT app, or why there's none", async () => {
    const { kube, calls } = fakeKube({ '/remote-control/pair': { action: 'pairing code', name: 'Hal', code: 'K7QP-2M9X', expiresAt: 1_800_000_600_000, device: 'agent-hal-0' } })
    const { code, out } = await run(['pair', 'hal'], kube)
    expect(code).toBe(0)
    expect(out).toContain('K7QP-2M9X')
    expect(out).toContain('"agent-hal-0"')
    expect(calls).toEqual([`${EXEC} POST /remote-control/pair {"agent":"hal"}`])
    const off = fakeKube({ '/remote-control/pair': { action: 'Remote Control is off for this agent (remoteControl in the chart)', name: 'Ada' } })
    const refused = await run(['pair', 'ada'], off.kube)
    expect(refused.code).toBe(1)
  })

  test('signing keys as allowed_signers lines', async () => {
    const { kube } = fakeKube({
      '/signing-keys': [
        { id: 'ada', name: 'Ada', key: 'ssh-ed25519 AAAA ada' },
        { id: 'bo', name: 'Bo', key: null, error: "Bo's desk is not linked just now" },
      ],
    })
    expect((await run(['signing-keys'], kube)).out).toBe("ada ssh-ed25519 AAAA ada\n# bo: Bo's desk is not linked just now")
  })

  test('restore: asks first, stops the agent, has the backup program restore, starts it again', async () => {
    const { kube, calls } = fakeKube({ '/stop': { action: 'stopped' }, '/start': { action: 'started' } })
    expect((await run(['restore', 'ada', '--from', '2026-12-01'], kube, ['n'])).code).toBe(1)
    expect(calls).toEqual([])
    const { code, out } = await run(['restore', 'ada', '--from', '2026-12-01'], kube, ['y'])
    expect(code).toBe(0)
    expect(out).toContain('ada: started')
    expect(calls).toEqual([
      `${EXEC} POST /stop {"agent":"ada"}`,
      '-n wstack wait --for=delete pod/agent-ada-0 --timeout=120s',
      '(through) -n wstack exec deploy/backup -c backup -- wstack-backup restore ada --from 2026-12-01',
      `${EXEC} POST /start {"agent":"ada"}`,
    ])
  })

  test('a restore that fails leaves the agent stopped, and says so', async () => {
    const { kube, calls } = fakeKube({ '/stop': { action: 'stopped' }, '/start': { action: 'started' } }, { restore: 3 })
    expect((await run(['restore', 'ada', '--from', 'latest', '--yes'], kube)).code).toBe(1)
    expect(calls.some(c => c.includes('POST /start'))).toBe(false)
  })

  test('restore --list asks the backup program', async () => {
    const { kube, calls } = fakeKube()
    await run(['restore', 'ada', '--list'], kube)
    expect(calls).toEqual(['(through) -n wstack exec deploy/backup -c backup -- wstack-backup snapshots ada'])
  })

  test("lines: the admin reads every line, or one, on the manager's admin socket", async () => {
    const line = { id: 'line-abcd1234', caller: 'laptop', agentName: 'Ada', created: 0, status: 'answered', messages: [
      { from: 'caller', author: 'laptop', text: 'Which port?', at: 0 },
      { from: 'agent', author: 'Ada', text: '8766.', at: 60_000 },
    ] }
    const { kube, calls } = fakeKube({ '/lines': { lines: [line] }, '/lines/line-abcd1234': line })
    expect((await run(['lines'], kube)).out).toBe('line-abcd1234  answered         laptop and Ada  Which port?')
    const one = await run(['lines', 'line-abcd1234'], kube)
    expect(one.out).toContain('line-abcd1234: laptop and Ada, answered')
    expect(one.out).toContain('[1970-01-01 00:01 UTC] Ada:\n8766.')
    expect(calls).toEqual([`${EXEC} GET /lines`, `${EXEC} GET /lines/line-abcd1234`])
  })

  test("door keys are made in the front door's pod, through kubectl exec", async () => {
    const calls: string[] = []
    const kube: Kube = {
      async run(args) {
        calls.push(args.join(' '))
        return { code: 0, stdout: args.includes('add') ? `sbk_${'a'.repeat(40)}\n` : args.includes('list') ? '[{"name":"laptop claude","created":"2026-12-09","source":"api"}]' : 'revoked laptop claude\n', stderr: '' }
      },
    }
    const made = await run(['door', 'keys', 'add', 'laptop', 'claude'], kube)
    expect(made.out).toContain(`key for laptop claude, shown only this once:\nsbk_${'a'.repeat(40)}`)
    expect((await run(['door', 'keys', 'list'], kube)).out).toBe('laptop claude  2026-12-09')
    expect((await run(['door', 'keys', 'revoke', 'laptop', 'claude'], kube)).out).toBe('revoked laptop claude')
    expect(calls[0]).toBe('-n wstack exec deploy/front-door -c front-door -- bun /opt/wstack/parts/front-door/frontdoor.ts keys add laptop claude')
    expect((await run(['door', 'keys', 'add'], kube)).code).toBe(2)
    // a computer's, for its daemon
    expect((await run(['door', 'keys', 'add', 'maple', '--computer'], kube)).out).toContain('wstack daemon authenticate')
    expect(calls.at(-1)).toEndWith('keys add maple --computer')
  })

  test('help, and what is not a command', async () => {
    const { kube } = fakeKube()
    expect((await run(['help'], kube)).out).toContain('wstack signing-keys')
    expect((await run(['help', 'door'], kube)).out).toContain('wstack door authenticate')
    expect((await run(['frobnicate'], kube)).code).toBe(2)
    expect((await run(['logs', 'Not_An_Id'], kube)).code).toBe(2)
  })

  test('the status table leaves out what the manager does not know', () => {
    expect(statusTable([{ id: 'ada', name: 'Ada', running: true, lastReport: { event: 'failed', at: 1000 }, freshStarts: 0 }], 61_000)).toBe(
      'ID   NAME  POD      LINK  SESSION  OPEN  NOTES\nada  Ada   running  -     -        -     failed 60s ago',
    )
  })
})
