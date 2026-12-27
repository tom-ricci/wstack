#!/usr/bin/env bun
/**
 * A handoff end to end, with the real Claude Code or Codex and a scripted model, so it costs
 * nothing. It needs the harness itself on the PATH, node, python3 and /proc, so it is not part of
 * `bun test`:
 *
 *   bun parts/desk/handoff-e2e.ts            (Claude Code)
 *   bun parts/desk/handoff-e2e.ts codex
 *
 * A post office runs here over a fake Discord, and agent-entrypoint.sh runs as it does in the
 * agent's container, in a home of its own. The first session starts jobs in several ways, and goes
 * on to a long command as its conversation gets too long. It has to be stopped and asked for its
 * handoff, and the next session has to start in the same container: what was started detached still
 * runs, and what belonged to the session has ended. The office keeps logs here, so the first
 * session's transcript has to be gone too, and with the log collector whole.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { type Config, DEFAULT_REACTIONS, DEFAULT_TIMING } from '@wstack/common/config.ts'
import { FakeServer, FakeTransport } from '@wstack/common/fake.ts'
import { PostOffice } from '@wstack/post-office/postoffice.ts'
import { fakeResponses, type Step, userTexts } from './codex/fake-responses.ts'
import { claudeUserTexts, fakeMessages } from './fake-messages.ts'
import { KEPT_RUNNING } from './restart.ts'

const kind = process.argv[2] ?? 'claude'
if (kind !== 'claude' && kind !== 'codex') throw new Error(`claude or codex, not ${kind}`)
const real = Bun.which(kind)
if (!real) throw new Error(`${kind} is not on the PATH`)

const dir = mkdtempSync(join(tmpdir(), 'handoff-e2e-'))
const home = join(dir, 'home')
const bin = join(dir, 'bin')
for (const d of [bin, join(home, '.codex')]) mkdirSync(d, { recursive: true })
const script = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })

const server = new FakeServer()
server.addUser('admin1', 'Sam')
server.addUser('botA', 'Ada', true)
server.addChannel({ id: 'general1', kind: 'text', name: 'general', serverId: 's1', serverName: 'Workshop' })
const harness: Omit<Config, 'stateDir' | 'token'> = {
  admins: ['admin1'], members: [], memberRoles: [], agents: [], servers: [], channels: ['general1'], readOnly: [],
  timing: { ...DEFAULT_TIMING }, features: { handoff: true },
  reactions: { ...DEFAULT_REACTIONS }, intents: { members: false, presence: false }, protectedPaths: [],
}
const linkToken = 'ada-link-0123456789abcdef'
const office = new PostOffice({
  dir: join(dir, 'office'),
  mailboxes: [{ id: 'ada', config: { ...harness, token: 'x', stateDir: '' }, linkToken }],
  transportFor: () => new FakeTransport(server, server.users.get('botA')!),
  log: () => {},
})
const http = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r, s) => office.server.upgrade(r, s), websocket: { ...office.server.websocket, maxPayloadLength: 128 * 1024 * 1024 } })
await office.start()

/** Each job is a sleep of its own length, which is how it is found among the processes. */
const JOBS = { background: 3001, detached: 3002, nohup: 3003, daemon: 3004, foreground: 3005 }
/** What outlives the command that started it: Codex ends a command's whole process group with it. */
const DETACHED = kind === 'claude' ? ['detached', 'nohup', 'daemon'] : ['daemon']
/** What runs once the jobs are started. */
const BEFORE = [...(kind === 'claude' ? ['background'] : []), ...DETACHED]
const shell = (command: string, extra: object = {}): Step =>
  kind === 'claude' ? { tool: 'Bash', args: { command, ...extra } } : { tool: 'exec_command', args: { cmd: command } }
const startJobs = [
  `sleep ${JOBS.detached} >/dev/null 2>&1 &`,
  `nohup sleep ${JOBS.nohup} >/dev/null 2>&1 &`,
  `python3 -c "import os\nif os.fork()==0:\n os.setsid()\n os.execvp('sleep',['sleep','${JOBS.daemon}'])"`,
].join(' ')
const textsOf = (request: object): string[] => (kind === 'claude' ? claudeUserTexts(request) : userTexts(request))
const NOTE = 'half of the work is done'
/** What ran when the first session went on to its long command. */
let before: string[] | undefined
const steps = [
  // Claude Code's own background commands; Codex has none
  ...(kind === 'claude' ? [shell(`sleep ${JOBS.background}`, { run_in_background: true })] : []),
  shell(startJobs),
  // the conversation is past the length at which the desk asks for a handoff; the desk may stop this
  // command before it has even started
  () => {
    // Codex ends what a command left in its process group a moment after the command
    for (let i = 0; i < 40 && before?.join() !== BEFORE.join(); i++) {
      if (i) Bun.sleepSync(50)
      before = running()
    }
    return { ...shell(`sleep ${JOBS.foreground}`), tokens: kind === 'claude' ? 365_000 : 236_000 }
  },
  (request: object) => shell(`echo ${NOTE} > '${/write your handoff \S+ to (\S+\.md)/.exec(textsOf(request).join('\n'))?.[1]}'`),
  { text: 'handed off' },
]
const model = kind === 'claude' ? fakeMessages(steps) : fakeResponses(steps)

// the image's paths, as this checkout has them
script('bun', `case "$1" in /opt/wstack/*) f="${join(import.meta.dir, '../..')}/\${1#/opt/wstack/}"; shift; exec ${process.execPath} "$f" "$@" ;; *) exec ${process.execPath} "$@" ;; esac`)
if (kind === 'codex') {
  script('wstack-codex-hook', `exec ${process.execPath} ${join(import.meta.dir, 'codex/hook.ts')} "$@"`)
  script('wstack-codex-tools', `exec ${process.execPath} ${join(import.meta.dir, 'codex/tools.ts')} "$@"`)
  writeFileSync(join(home, '.codex/config.toml'), `model = "fake-model"
model_provider = "fake"

[model_providers.fake]
name = "fake"
base_url = "${model.url}"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`)
}
/** The log collector: what it was sent of each transcript. */
const logged = new Map<string, string>()
const collector = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: async r => {
    if (new URL(r.url).pathname === '/lines') {
      const { file, text } = (await r.json()) as { file: string; text: string }
      logged.set(file, `${logged.get(file) ?? ''}${text}\n`)
    }
    return Response.json({})
  },
})
const transcripts = () => {
  const folder = join(home, kind === 'claude' ? '.claude/projects' : '.codex/sessions')
  return existsSync(folder) ? (readdirSync(folder, { recursive: true }) as string[]).filter(f => f.endsWith('.jsonl')).map(f => ({ file: f, text: readFileSync(join(folder, f), 'utf8') })) : []
}
const configFile = join(dir, 'agent.json')
writeFileSync(configFile, JSON.stringify({ ...harness, stateDir: join(home, '.local/state/wstack'), postOffice: `ws://127.0.0.1:${http.port}/link` }))
const logFile = join(dir, 'log')
Bun.spawn(['sh', join(import.meta.dir, 'agent-entrypoint.sh')], {
  cwd: home,
  detached: true,
  // nothing of this machine's own agent: its settings, its logins, its home
  env: {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: dir, IS_SANDBOX: '1', DISABLE_AUTOUPDATER: '1',
    WSTACK_HARNESS: kind, WSTACK_AGENT_ID: 'ada', WSTACK_CONFIG: configFile, WSTACK_LINK_TOKEN: linkToken,
    WSTACK_INTRODUCTION: join(dir, 'none'), WSTACK_RUN_DIR: join(dir, 'none'), WSTACK_ETC_DIR: join(dir, 'none'),
    WSTACK_LOGS_URL: `http://127.0.0.1:${collector.port}`, WSTACK_LOGS_TOKEN: 'tok',
    ...(kind === 'claude'
      ? { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'sk-fake-000000000000000000000', ANTHROPIC_MODEL: 'claude-opus-5-6' }
      : { CODEX_BIN: real }),
  },
  stdout: Bun.file(logFile),
  stderr: Bun.file(logFile),
})

/** Everything that runs with the test's home, whatever started it. */
function processes(): { pid: number; command: string }[] {
  return readdirSync('/proc').filter(p => /^\d+$/.test(p)).flatMap(p => {
    try {
      if (!readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').includes(`HOME=${home}`)) return []
      return [{ pid: Number(p), command: readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').join(' ').trim() }]
    } catch {
      return [] // gone meanwhile, or not ours to read
    }
  })
}
const runs = (seconds: number) => processes().some(p => p.command === `sleep ${seconds}`)
const running = () => Object.entries(JOBS).filter(([, seconds]) => runs(seconds)).map(([name]) => name)
const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '')
const until = async (what: string, check: () => boolean) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > 30_000) throw new Error(`timed out: ${what}`)
    await Bun.sleep(50)
  }
  console.log(`ok: ${what} (${Date.now() - start} ms)`)
}
const same = (what: string, got: string[], want: string[]) => {
  if (got.join() !== want.join()) throw new Error(`${what}: ${got.join(', ') || 'none'}, not ${want.join(', ')}`)
  console.log(`ok: ${what}: ${got.join(', ')}`)
}

let failed = false
try {
  await until('the agent signed in', () => office.mailboxes.get('ada')!.link.connected)
  server.post('admin1', 'general1', '<@botA> hello')
  await until('the first session started its jobs', () => before !== undefined)
  same('running before the handoff', before!, BEFORE)
  const hello = model.requests.flatMap(textsOf).find(t => t.includes('hello') && t.includes('<channel source="discord"'))
  const disk = /^<channel [^>]* disk="(\d+% used, [^"]+)"/m.exec(hello ?? '')?.[1]
  if (!disk) throw new Error(`the message did not say how full the disk is: ${hello}`)
  console.log(`ok: the message said how full the disk is (${disk})`)
  const first = transcripts().map(t => t.file)
  if (!first.length) throw new Error('the first session has no transcript')
  await until('the desk restarted for the handoff', () => log().includes('restarting: handoff'))
  const fresh = () => model.requests.map(r => textsOf(r).join('\n')).find(t => t.includes('fresh session'))
  await until('the next session asked the model', () => fresh() !== undefined)
  same('still running after it', running(), DETACHED)
  if (!fresh()!.includes(KEPT_RUNNING)) throw new Error('the next session was not told that its container kept running')
  console.log('ok: the next session was told so')
  const handoffs = join(home, '.local/state/wstack/handoffs')
  const notes = readdirSync(handoffs).filter(f => f.endsWith('.md'))
  if (!notes.some(f => readFileSync(join(handoffs, f), 'utf8').includes(NOTE) && fresh()!.includes(f))) throw new Error(`the next session was not pointed at the handoff (${notes.join(', ') || 'none written'})`)
  console.log('ok: it was pointed at the handoff')
  same('left of the first session’s transcripts', transcripts().map(t => t.file).filter(f => first.includes(f)), [])
  // Codex writes a command into its transcript as JSON inside a string
  if (!first.some(f => logged.get(f)?.includes(NOTE))) throw new Error('the collector doesn’t have the first session to its end')
  console.log('ok: the collector has the first session to its end')
} catch (e) {
  failed = true
  console.error(String(e))
  console.error(`--- running:\n${processes().map(p => `${p.pid} ${p.command.slice(0, 100)}`).join('\n')}\n--- the agent's log:\n${log().slice(-4000)}`)
}
// the entrypoint first, so it starts nothing again
for (const { pid } of processes().sort((a, b) => a.pid - b.pid)) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {}
}
await office.stop()
http.stop(true)
collector.stop(true)
model.stop()
if (!failed) rmSync(dir, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
