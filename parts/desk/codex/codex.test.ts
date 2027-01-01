/**
 * The Codex harness against the real `codex app-server`, with a fake model (fake-responses.ts) in
 * place of OpenAI's: no login, no network. Skipped unless CODEX_BIN names a Codex binary.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SessionEvent, StartOptions } from '../harness.ts'
import { SessionHost } from '../session-host.ts'
import { type AllowedAppTools, answerRequest, codexApps, codexHarness, codexUsage, threadPermissions } from './codex.ts'
import { spawnAppServer } from './rpc.ts'
import type { Rpc, Transport } from './rpc.ts'
import { fakeResponses, type Step, userTexts } from './fake-responses.ts'

const CODEX = process.env.CODEX_BIN
// a Codex home signed in to OpenAI (its auth.json): the tests with the real model run too. They
// spend a little of that account's usage, so CI leaves them out
const REAL = process.env.CODEX_REAL_HOME
// bwrap, where it can make a mount namespace (some CI runners forbid that)
const BWRAP = Bun.which('bwrap') !== null && Bun.spawnSync(['bwrap', '--dev-bind', '/', '/', '--tmpfs', '/etc', 'true']).exitCode === 0
const here = import.meta.dir

describe('codexUsage', () => {
  test('the shorter window is the five hours, the longer the week', () => {
    const u = codexUsage({
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
      rateLimitReachedType: null,
    })
    expect(u.rate_limits_available).toBe(true)
    expect(u.rate_limits!.five_hour).toEqual({ utilization: 12, resets_at: new Date(1_800_000_000_000).toISOString() })
    expect(u.rate_limits!.seven_day!.utilization).toBe(40)
  })
  test('no windows: nothing to say', () => {
    expect(codexUsage({ primary: null, secondary: null, rateLimitReachedType: null }).rate_limits_available).toBe(false)
  })
})

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

/** A Codex home with the fake model, the office's tools and the Stop hook, as the image sets them. */
function office(script: Parameters<typeof fakeResponses>[0], options: { system?: boolean; real?: string; login?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wstack-codex-'))
  const home = join(root, 'codex-home')
  const state = join(root, 'state')
  const bin = join(root, 'bin')
  const cwd = join(root, 'desk')
  for (const d of [home, state, bin, cwd]) mkdirSync(d, { recursive: true })
  // login: the model needs the agent's OpenAI login, as OpenAI's does
  const fake = fakeResponses(script, { requireAuth: options.login })
  for (const [name, file] of [['wstack-codex-hook', 'hook.ts'], ['wstack-codex-tools', 'tools.ts']]) {
    writeFileSync(join(bin, name!), `#!/bin/sh\nexec bun ${join(here, file!)} "$@"\n`)
    chmodSync(join(bin, name!), 0o755)
  }
  // real: the model is OpenAI's, with the login in that Codex home
  if (options.real) copyFileSync(join(options.real, 'auth.json'), join(home, 'auth.json'))
  const provider = options.real
    ? `model = "${process.env.WSTACK_CODEX_MODEL ?? 'gpt-6.3-astra'}"\n`
    : `model = "fake-model"
model_provider = "fake"

[model_providers.fake]
name = "fake"
base_url = "${fake.url}"
wire_api = "responses"
requires_openai_auth = ${options.login ? 'true' : 'false'}
supports_websockets = false
`
  // the image's system config (config.toml beside codex.ts), in /etc/codex or with the user's
  const etc = join(root, 'etc-codex')
  mkdirSync(etc)
  const system = readFileSync(join(here, 'config.toml'), 'utf8')
  if (options.system) {
    writeFileSync(join(etc, 'config.toml'), system)
    writeFileSync(join(home, 'config.toml'), provider)
  } else writeFileSync(join(home, 'config.toml'), `${provider}\n${system}`)
  const before = { CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH, WSTACK_STATE_DIR: process.env.WSTACK_STATE_DIR }
  process.env.CODEX_HOME = home
  process.env.PATH = `${bin}:${process.env.PATH}`
  process.env.WSTACK_STATE_DIR = state
  cleanups.push(() => {
    fake.stop()
    Object.assign(process.env, before)
    rmSync(root, { recursive: true, force: true })
  })
  return { fake, state, cwd, etc }
}

type Run = {
  host: SessionHost
  events: SessionEvent[]
  calls: { name: string; args: unknown }[]
  stops: boolean[]
  session: ReturnType<ReturnType<typeof codexHarness>['start']>
  /** Resolves once a turn ends (the nth, counting from 1). */
  turnEnd(n?: number, ms?: number): Promise<void>
}

function run(o: ReturnType<typeof office>, extra: Partial<StartOptions> & { system?: boolean; codex?: { model?: string; effort?: string; fast?: boolean; subagents?: number; subagentDepth?: number; remoteControl?: boolean; allowedAppTools?: AllowedAppTools; transport?: () => Transport } } = {}): Run {
  const facts = new Map<string, string>()
  const host = new SessionHost({ getFact: k => facts.get(k) ?? null, setFact: (k, v) => void facts.set(k, v) }, () => {})
  const events: SessionEvent[] = []
  const calls: { name: string; args: unknown }[] = []
  const stops: boolean[] = []
  // with the system config: codex in a mount namespace whose /etc/codex is the test's
  const transport = extra.system
    ? () => {
        // /etc as it is, on a tmpfs where /etc/codex can be made
        const keep = readdirSync('/etc').flatMap(f => ['--bind', `/etc/${f}`, `/etc/${f}`])
        return spawnAppServer(['bwrap', '--dev-bind', '/', '/', '--tmpfs', '/etc', ...keep, '--bind', o.etc, '/etc/codex', CODEX!, 'app-server'], process.env, () => {}).transport
      }
    : undefined
  const settings = extra.codex ?? {}
  delete extra.system
  delete extra.codex
  const session = codexHarness({ stateDir: o.state, ...settings, ...(transport ? { transport } : {}) }).start({
    cwd: o.cwd,
    input: host.input(),
    tools: {
      instructions: 'You are on Discord. Answer with reply.',
      list: () => [{ name: 'reply', description: 'Send a message', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
      call: async (name, args) => {
        calls.push({ name, args })
        return { content: [{ type: 'text', text: 'sent' }] }
      },
    },
    resume: false,
    permissions: 'bypass',
    handoffs: true,
    canUseTool: async () => ({ behavior: 'allow' }),
    onStop: async active => {
      stops.push(active)
      return {}
    },
    onCompacted: () => {},
    log: line => process.env.DEBUG && console.error(line),
    ...extra,
  })
  const waiters: { n: number; resolve: () => void }[] = []
  let ended = 0
  void (async () => {
    for await (const e of session.events) {
      events.push(e)
      if (e.type !== 'log' && e.type !== 'step') host.event(e)
      if (e.type === 'turn-end') {
        ended++
        for (const w of waiters.filter(w => w.n <= ended)) w.resolve()
      }
    }
  })()
  cleanups.push(() => session.close())
  return {
    host,
    events,
    calls,
    stops,
    session,
    turnEnd: (n = 1, ms = 25_000) =>
      new Promise<void>((resolve, reject) => {
        if (ended >= n) return resolve()
        waiters.push({ n, resolve })
        setTimeout(() => reject(new Error(`turn ${n} did not end; events: ${JSON.stringify(events).slice(0, 2000)}`)), ms)
      }),
  }
}

describe('permissions', () => {
  test('bypass: no sandbox, and only an app write (an MCP elicitation) asks', () => {
    expect(threadPermissions('bypass')).toEqual({
      sandbox: 'danger-full-access',
      config: { approval_policy: { granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true } } },
    })
  })

  test('auto: the sandbox, and auto-review decides each step out of it', () => {
    const auto = threadPermissions('auto')
    expect(auto).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' })
    expect(auto.config).toMatchObject({ 'sandbox_workspace_write.network_access': false })
    expect(auto.config['sandbox_workspace_write.writable_roots']).toContain('/shared')
  })

  test('ask: the sandbox, and the admins decide each step out of it', () => {
    expect(threadPermissions('ask')).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write' })
  })

  // as codex 0.177.3 sends it for a ChatGPT app tool that writes
  const appWrite = {
    threadId: 't',
    turnId: 'u',
    serverName: 'codex_apps',
    mode: 'form',
    message: 'Allow ChatGPT Space to run tool "chatgpt_space.create_page"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      source: 'connector',
      tool_name: 'chatgpt_space.create_page',
      connector_name: 'ChatGPT Space',
      tool_params: { title: 'notes' },
    },
  }

  test("an app's write becomes a card, and the admin's answer goes back", async () => {
    const asked: unknown[][] = []
    const allow = await answerRequest('mcpServer/elicitation/request', appWrite, async (...a) => {
      asked.push(a.filter(x => !(x instanceof AbortSignal)))
      return { behavior: 'allow', updatedInput: {} }
    })
    expect(asked).toEqual([['ChatGPT Space: chatgpt_space.create_page', { title: 'notes' }, { why: 'a ChatGPT app tool that writes', person: true }]])
    expect(allow).toEqual({ action: 'accept', content: {}, _meta: null })
    const deny = await answerRequest('mcpServer/elicitation/request', appWrite, async () => ({ behavior: 'deny', message: 'no' }))
    expect(deny).toEqual({ action: 'decline', content: null, _meta: null })
  })

  test('the app tools that needn\'t ask are approved by name, and nothing else of their app is', () => {
    expect(codexApps({ connector_sound: ['sound.generate_audio', 'sound.extend_audio'], connector_none: [] })).toEqual({
      'apps.connector_sound': { tools: { 'sound.generate_audio': { approval_mode: 'approve' }, 'sound.extend_audio': { approval_mode: 'approve' } } },
    })
    expect(codexApps({})).toEqual({})
  })

  test('any other elicitation is declined without asking', async () => {
    let asked = false
    const r = await answerRequest('mcpServer/elicitation/request', { ...appWrite, _meta: null }, async () => {
      asked = true
      return { behavior: 'allow', updatedInput: {} }
    })
    expect(r).toEqual({ action: 'decline', content: null, _meta: null })
    expect(asked).toBe(false)
  })
})

describe.skipIf(!CODEX)('the Codex harness, with codex app-server', () => {
  // fast mode is the model's service tier: Codex sends it only for a model that has one (GPT-6.3
  // Astra, here behind the fake server), as the tier's own name, priority
  test('fast mode and the effort reach the model', async () => {
    const o = office([{ text: 'hi' }])
    const r = run(o, { codex: { model: 'gpt-6.3-astra', effort: 'high', fast: true } })
    r.host.send('hello')
    await r.turnEnd()
    expect(o.fake.requests[0]).toMatchObject({ model: 'gpt-6.3-astra', service_tier: 'priority', reasoning: { effort: 'high' } })
  })

  // agents.max_concurrent_threads_per_session and agents.max_depth, set in the thread's config
  test('the subagent limits reach Codex', async () => {
    // by who asks, not by who asks first: the subagent (not offered spawn_agent) is still at work when
    // the second is asked for
    const mine: Step[] = [{ tool: 'spawn_agent', args: { message: 'say a' } }, { tool: 'spawn_agent', args: { message: 'say b' } }]
    const answer = (q: object): Step => (JSON.stringify(q).includes('"name":"spawn_agent"') ? (mine.shift() ?? { text: 'done' }) : { text: 'a', delayMs: 3000 })
    const o = office(Array.from({ length: 8 }, () => answer))
    const r = run(o, { codex: { subagents: 1, subagentDepth: 1 } })
    r.host.send('hello')
    // every request carries the whole conversation: each output once
    const outputs = () => [...new Set(o.fake.requests.flatMap(q => ((q as { input?: { type?: string; output?: unknown }[] }).input ?? []).filter(i => i.type === 'function_call_output').map(i => JSON.stringify(i.output))))]
    // who was offered spawn_agent, request by request
    const offers = () => o.fake.requests.map(q => JSON.stringify((q as { tools?: unknown }).tools ?? []).includes('spawn_agent'))
    // the subagent's own request may come after the refusal: wait for both
    for (let i = 0; i < 100 && !(outputs().some(x => x.includes('limit')) && offers().includes(false)); i++) await Bun.sleep(100)
    // the second at once is refused
    expect(outputs().filter(x => x.includes('agent_id'))).toHaveLength(1)
    expect(outputs().some(x => x.includes('agent thread limit reached'))).toBe(true)
    // depth 1: the subagent is offered no spawn_agent of its own
    expect(offers()).toContain(false)
  }, 30_000)

  test('without fast mode, no service tier', async () => {
    const o = office([{ text: 'hi' }])
    const r = run(o, { codex: { model: 'gpt-6.3-astra' } })
    r.host.send('hello')
    await r.turnEnd()
    expect(o.fake.requests[0]).toMatchObject({ model: 'gpt-6.3-astra' })
    expect((o.fake.requests[0] as Record<string, unknown>).service_tier).toBeUndefined()
  })

  // Remote Control needs the agent's ChatGPT login to enroll: without one it is on but errored,
  // and a pairing code can't be made yet. What the app does with a code is checked by hand
  test('Remote Control: on when the chart says, and pairing says what it needs', async () => {
    const o = office([{ text: 'hi' }])
    const r = run(o, { codex: { remoteControl: true } })
    r.host.send('hello')
    await r.turnEnd()
    const lines = () => r.events.flatMap(e => (e.type === 'log' ? [e.line] : []))
    for (let i = 0; i < 50 && !lines().some(l => /remote control: errored/.test(l)); i++) await Bun.sleep(100)
    expect(lines()).toContainEqual(expect.stringMatching(/^remote control: (connecting|errored) as ".+"$/))
    expect(r.session.pairDevice).toBeFunction()
    await expect(r.session.pairDevice!()).rejects.toThrow(/enrollment.*wstack login/)
  }, 30_000)

  test('Remote Control: off, no pairing', async () => {
    const o = office([{ text: 'hi' }])
    const r = run(o)
    r.host.send('hello')
    await r.turnEnd()
    expect(r.events.some(e => e.type === 'log' && e.line.startsWith('remote control'))).toBe(false)
    await expect(r.session.pairDevice!()).rejects.toThrow(/off for this agent/)
  }, 30_000)

  test('a message starts a turn, is read, and the turn ends', async () => {
    const o = office([{ text: 'hello back' }])
    const r = run(o)
    const uuid = r.host.send('hello')
    await r.turnEnd()
    expect(r.events).toContainEqual({ type: 'lifecycle', uuid, state: 'started' })
    expect(r.events).toContainEqual({ type: 'turn-end', ok: true })
    expect(r.host.probe().status).toBe('idle')
    expect(userTexts(o.fake.requests[0]!)).toContain('hello')
    // the context, against the model's window
    const u = await r.session.contextUsage()
    expect(u.totalTokens).toBe(1010)
    expect(u.maxTokens).toBeGreaterThan(0)
    // the Stop hook asked the desk
    expect(r.stops).toEqual([false])
  }, 30_000)

  test("the office's tools reach the desk", async () => {
    const o = office([{ tool: 'reply', args: { text: 'hi there' } }, { text: 'sent it' }])
    const r = run(o)
    r.host.send('say hi')
    await r.turnEnd()
    expect(r.calls).toEqual([{ name: 'reply', args: { text: 'hi there' } }])
    // the tools came with the post office's instructions
    expect(JSON.stringify(o.fake.requests[0])).toContain('You are on Discord. Answer with reply.')
  }, 30_000)

  test('a message while a turn runs goes into that turn', async () => {
    const o = office([{ text: 'first', delayMs: 2000 }, { text: 'second' }])
    const r = run(o)
    r.host.send('one')
    await Bun.sleep(700)
    const two = r.host.send('two')
    await r.turnEnd()
    await Bun.sleep(300)
    expect(r.events.filter(e => e.type === 'turn-end')).toHaveLength(1)
    expect(r.events).toContainEqual({ type: 'lifecycle', uuid: two, state: 'started' })
    expect(userTexts(o.fake.requests.at(-1)!)).toContain('two')
  }, 30_000)

  test('the Stop gate can keep the turn going once', async () => {
    const o = office([{ text: 'done?' }, { text: 'answered them' }])
    let blocked = false
    const r = run(o, {
      onStop: async () => {
        if (blocked) return {}
        blocked = true
        return { decision: 'block', reason: 'Sam is still waiting for an answer.' }
      },
    })
    r.host.send('hi')
    await r.turnEnd()
    expect(o.fake.requests).toHaveLength(2)
    expect(JSON.stringify(o.fake.requests[1])).toContain('Sam is still waiting for an answer.')
  }, 30_000)

  test('the conversation goes on after a restart', async () => {
    const o = office([{ text: 'noted' }, { text: 'still here' }])
    const first = run(o)
    first.host.send('remember the word banana')
    await first.turnEnd()
    first.session.close()
    // Codex lets one process write a thread at a time
    await (first.session.raw as Rpc).closed
    await Bun.sleep(500)
    expect(codexHarness({ stateDir: o.state }).hasConversation(o.cwd)).toBe(true)
    const second = run(o, { resume: true })
    second.host.send('what was the word?')
    await second.turnEnd()
    expect(userTexts(o.fake.requests.at(-1)!)).toEqual(expect.arrayContaining(['remember the word banana', 'what was the word?']))
  }, 40_000)

  test("the chart's MCP servers are in the session, beside the office's tools", async () => {
    const o = office([{ tool: 'echo', args: { text: 'from the chart' } }, { text: 'done' }])
    // a small MCP server, as a program of its own
    const server = join(here, `echo-${process.pid}.test-server.ts`)
    writeFileSync(
      server,
      `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
const s = new McpServer({ name: 'echo', version: '1.0.0' }, { capabilities: { tools: {} } })
s.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', description: 'Says it back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] }))
s.server.setRequestHandler(CallToolRequestSchema, async r => ({ content: [{ type: 'text', text: \`\${process.env.GREETING} \${r.params.arguments?.text}\` }] }))
await s.connect(new StdioServerTransport())
`,
    )
    cleanups.push(() => rmSync(server))
    const asked: string[] = []
    const r = run(o, {
      mcpServers: { 'echo-server': { command: process.execPath, args: [server], env: { GREETING: 'heard' } } },
      canUseTool: async tool => (asked.push(tool), { behavior: 'deny', message: 'no' }),
    })
    r.host.send('say it')
    await r.turnEnd()
    expect(JSON.stringify(o.fake.requests[0]!.tools)).toContain('reply')
    // its tool ran, and with permissions bypass nobody was asked
    expect(JSON.stringify(o.fake.requests[1]!.input)).toContain('heard from the chart')
    expect(asked).toEqual([])
  }, 30_000)

  // Codex tells the model only that the step was declined: what to do about it follows as a message
  test('a flagged step the desk sends back is declined, and the agent hears why in the same turn', async () => {
    const step = { tool: 'exec_command', args: { cmd: 'touch /flagged', sandbox_permissions: 'require_escalated', justification: 'a test' } }
    const o = office([step, { text: 'thinking', delayMs: 500 }, { text: 'simpler, then' }])
    const asked: string[] = []
    const r = run(o, {
      permissions: 'ask',
      canUseTool: async (tool, input) => (asked.push(`${tool} ${input.command}`), { behavior: 'deny', message: 'Do it again, more simply.', retry: true }),
    })
    r.host.send('go')
    await r.turnEnd()
    if (process.env.DEBUG) console.error(JSON.stringify(o.fake.requests[0]!.tools).slice(0, 3000), JSON.stringify(o.fake.requests.at(-1)!.input).slice(-1500))
    expect(asked).toHaveLength(1)
    expect(asked[0]).toContain('touch /flagged')
    expect(userTexts(o.fake.requests.at(-1)!).join()).toContain('Do it again, more simply.')
    expect(r.events.filter(e => e.type === 'turn-end')).toHaveLength(1)
  }, 30_000)

  test('interrupting stops the turn', async () => {
    const o = office([{ text: 'slow', delayMs: 5000 }])
    const r = run(o)
    r.host.send('take your time')
    await Bun.sleep(800)
    await r.host.interrupt(r.session)
    await r.turnEnd()
    const end = r.events.find(e => e.type === 'turn-end')
    expect(end).toMatchObject({ ok: false })
    // stopped on purpose: not a failure
    expect(r.host.probe().status).toBe('idle')
  }, 30_000)

  test.skipIf(!BWRAP)("the image's system config: the tools and the Stop gate from /etc/codex", async () => {
    const o = office([{ tool: 'reply', args: { text: 'from etc' } }, { text: 'ok' }], { system: true })
    const r = run(o, { system: true })
    r.host.send('hi')
    await r.turnEnd()
    expect(r.calls).toEqual([{ name: 'reply', args: { text: 'from etc' } }])
    expect(r.stops).toEqual([false])
  }, 30_000)

  // the exception goes on top of the system config's rule for apps, which stays for all the others
  test.skipIf(!BWRAP)('an allowed app tool leaves the rule that a write asks in place', async () => {
    const o = office([{ text: 'ok' }], { system: true })
    const keep = readdirSync('/etc').flatMap(f => ['--bind', `/etc/${f}`, `/etc/${f}`])
    // as the command line's config, which config/read shows (it doesn't show a thread's)
    const app = 'apps.connector_sound={tools={"sound.generate_audio"={approval_mode="approve"}}}'
    const { transport } = spawnAppServer(['bwrap', '--dev-bind', '/', '/', '--tmpfs', '/etc', ...keep, '--bind', o.etc, '/etc/codex', CODEX!, '-c', app, 'app-server'], process.env, () => {})
    const r = run(o, { codex: { allowedAppTools: { connector_sound: ['sound.generate_audio'] }, transport: () => transport } })
    r.host.send('hi')
    await r.turnEnd()
    const { config } = await (r.session.raw as Rpc).request<{ config: { apps: Record<string, unknown> } }>('config/read', {})
    expect(config.apps).toMatchObject({
      _default: { default_tools_approval_mode: 'writes', approvals_reviewer: 'user' },
      connector_sound: { enabled: true, default_tools_approval_mode: null, tools: { 'sound.generate_audio': { approval_mode: 'approve' } } },
    })
  }, 30_000)

  test("the agent's memory comes in at the start", async () => {
    const o = office([{ text: 'ok' }])
    const home = join(o.cwd, '..', 'home')
    mkdirSync(join(home, 'memory'), { recursive: true })
    writeFileSync(join(home, 'memory', 'MEMORY.md'), '- [Deploys](deploys.md) — deploys wait for Sam\n')
    const before = process.env.HOME
    process.env.HOME = home
    cleanups.push(() => (process.env.HOME = before))
    const r = run(o)
    r.host.send('hi')
    await r.turnEnd()
    const sent = JSON.stringify(o.fake.requests[0])
    expect(sent).toContain('deploys wait for Sam')
    expect(sent).toContain(join(home, 'memory'))
  }, 30_000)
  test('a turn with nothing new goes on from what the thread holds', async () => {
    // what the desk does when a new login cut a turn off
    const o = office([{ text: 'one' }, { text: 'two' }])
    const r = run(o)
    r.host.send('the message')
    await r.turnEnd()
    const rpc = r.session.raw as Rpc
    const [threadId] = (await rpc.request<{ data: string[] }>('thread/loaded/list', {})).data
    await rpc.request('config/read', {})
    await rpc.request('turn/start', { threadId, input: [] })
    await r.turnEnd(2)
    expect(r.events.filter(e => e.type === 'turn-end')).toEqual([{ type: 'turn-end', ok: true }, { type: 'turn-end', ok: true }])
    expect(o.fake.requests).toHaveLength(2)
    expect(userTexts(o.fake.requests[1]!).filter(t => t.includes('the message'))).toHaveLength(1)
  }, 30_000)

  test('a login made by `codex login` reaches the thread already running', async () => {
    const o = office([{ text: 'one' }, { text: 'two' }], { login: true })
    const r = run(o)
    r.host.send('before the login')
    await r.turnEnd()
    expect(r.events.find(e => e.type === 'turn-end')).toMatchObject({ ok: false })
    // the login command in a process of its own, as login.ts runs it (with a key here: a device
    // code needs OpenAI's page)
    const cli = Bun.spawn([CODEX!, 'login', '--with-api-key'], { stdin: new Blob(['sk-test\n']), stdout: 'ignore', stderr: 'ignore', env: process.env })
    expect(await cli.exited).toBe(0)
    r.host.send('after the login')
    await r.turnEnd(2)
    expect(r.events.filter(e => e.type === 'turn-end').at(-1)).toMatchObject({ ok: true })
    expect(o.fake.auth.at(-1)).toBe('Bearer sk-test')
    // also when Codex dropped its network policy under the turn, and the desk started it again
    expect(userTexts(o.fake.requests.at(-1)!).filter(t => t.includes('after the login'))).toHaveLength(1)
  }, 60_000)
})

// Codex fails such a turn only now and then (codex.ts, LOGIN_CHANGED), so an app-server that says it did
describe('a turn that a new login cut off', () => {
  /** An app-server that ends the first turns with these errors, and the ones after them well. */
  function cutOff(errors: string[]) {
    const asked: { method: string; params: any }[] = []
    const out: string[] = []
    let wake = () => {}
    let open = true
    let turns = 0
    const say = (m: object) => {
      out.push(JSON.stringify(m))
      wake()
    }
    const transport: Transport = {
      write(line) {
        const m = JSON.parse(line)
        if (m.id === undefined) return
        asked.push(m)
        const id = `turn-${++turns}`
        if (m.method !== 'turn/start') {
          turns--
          return say({ id: m.id, result: m.method === 'thread/start' ? { thread: { id: 't' } } : {} })
        }
        say({ id: m.id, result: { turn: { id } } })
        say({ method: 'turn/started', params: { turn: { id } } })
        const message = errors.shift()
        say({ method: 'turn/completed', params: { turn: message ? { id, status: 'failed', error: { message, codexErrorInfo: 'other' } } : { id, status: 'completed' } } })
      },
      lines: (async function* () {
        while (open || out.length) {
          if (out.length) yield out.shift()!
          else await new Promise<void>(r => (wake = r))
        }
      })(),
      close() {
        open = false
        wake()
      },
    }
    return { transport, asked }
  }
  const gone = 'Fatal error: application network policy is unavailable'
  async function sent(errors: string[]) {
    const o = office([])
    const server = cutOff(errors)
    const r = run(o, { codex: { transport: () => server.transport } })
    r.host.send('hi')
    await r.turnEnd(1, 5000)
    return { ends: r.events.filter(e => e.type === 'turn-end'), asked: server.asked.filter(a => /^turn|^config\/read/.test(a.method)).map(a => [a.method, a.params.input?.length]) }
  }

  test('starts again once Codex has read its configuration, without the message a second time', async () => {
    for (const error of [gone, 'Fatal error: application network permission was revoked']) {
      const { ends, asked } = await sent([error])
      expect(ends).toEqual([{ type: 'turn-end', ok: true }])
      expect(asked).toEqual([['turn/start', 1], ['config/read', undefined], ['turn/start', 0]])
    }
  })

  test('only once: the second time it is an error like any other', async () => {
    const { ends, asked } = await sent([gone, gone])
    expect(ends).toEqual([{ type: 'turn-end', ok: false, error: `failed: ${gone} (other)` }])
    expect(asked).toHaveLength(3)
  })

  test('another error ends the turn', async () => {
    const { ends, asked } = await sent(['no'])
    expect(ends).toMatchObject([{ ok: false }])
    expect(asked).toHaveLength(1)
  })
})

describe.skipIf(!CODEX || !REAL)('the Codex harness, with the real model', () => {
  // the model makes its tool calls its own way (code mode, through codex-code-mode-host), which
  // the fake model does not: only a real one shows they work
  test("the model runs a command and replies with the office's tool", async () => {
    const o = office([], { real: REAL })
    const r = run(o)
    r.host.send('This is a test of your tools. First run the shell command `echo tools-ok` and read its output. Then call the reply tool once, with text set to exactly what the command printed. Then end your turn.')
    await r.turnEnd(1, 170_000)
    expect(r.events.filter(e => e.type === 'turn-end').at(-1)).toMatchObject({ ok: true })
    expect(r.calls).toContainEqual({ name: 'reply', args: { text: 'tools-ok' } })
  }, 180_000)

  test('it edits a file in its desk', async () => {
    const o = office([], { real: REAL })
    const r = run(o)
    r.host.send('This is a test of your tools. Create the file notes.txt in your current directory, containing exactly the line `edited by codex`. Then end your turn; no reply is needed.')
    await r.turnEnd(1, 170_000)
    expect(readFileSync(join(o.cwd, 'notes.txt'), 'utf8').trim()).toBe('edited by codex')
  }, 180_000)

  test('the Stop gate keeps it going until it answers', async () => {
    const o = office([], { real: REAL })
    const facts = { blocked: 0 }
    const r = run(o, {
      onStop: async active => {
        // the desk's gate: a message still open, so the turn goes on
        if (r.calls.length === 0 && facts.blocked++ < 2) return { decision: 'block', reason: 'A message is still open: answer it with the reply tool, with text `gate-ok`, before you stop.' }
        return {}
      },
    })
    r.host.send('This is a test. Do nothing and end your turn right away.')
    await r.turnEnd(1, 170_000)
    expect(facts.blocked).toBeGreaterThan(0)
    expect(r.calls).toContainEqual({ name: 'reply', args: { text: 'gate-ok' } })
  }, 180_000)

  test("its memory comes in at the start", async () => {
    const o = office([], { real: REAL })
    const home = join(o.cwd, '..', 'home')
    mkdirSync(join(home, 'memory'), { recursive: true })
    writeFileSync(join(home, 'memory', 'MEMORY.md'), '- Sam likes the bird called `heron-42`.\n')
    const before = process.env.HOME
    process.env.HOME = home
    cleanups.push(() => (process.env.HOME = before))
    const r = run(o)
    r.host.send('This is a test. Without reading any file, call the reply tool once with the name of the bird Sam likes, as your memory index gives it, and nothing else. Then end your turn.')
    await r.turnEnd(1, 170_000)
    expect(JSON.stringify(r.calls)).toContain('heron-42')
  }, 180_000)

  test.skipIf(!BWRAP)("with the image's system config in /etc/codex", async () => {
    const o = office([], { real: REAL, system: true })
    const r = run(o, { system: true })
    r.host.send('This is a test of your tools. Call the reply tool once with text `etc-ok`. Then end your turn.')
    await r.turnEnd(1, 170_000)
    expect(r.calls).toContainEqual({ name: 'reply', args: { text: 'etc-ok' } })
  }, 180_000)

  test('a message that comes in mid-turn reaches the turn running', async () => {
    const o = office([], { real: REAL })
    const r = run(o)
    r.host.send('This is a test. Run the shell command `sleep 20`, then call the reply tool once with every code word you were given in this conversation, separated by spaces. Then end your turn.')
    await Bun.sleep(6000)
    r.host.send('Another code word: `kestrel`.')
    await r.turnEnd(1, 170_000)
    expect(JSON.stringify(r.calls)).toContain('kestrel')
  }, 180_000)
})
