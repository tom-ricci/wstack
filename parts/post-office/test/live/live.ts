#!/usr/bin/env bun
/**
 * The live suite: real agents and the real router in an office whose Discord is in memory, scored
 * on who answers what. It is not part of `bun test`: every case is a few real turns, which use the
 * plan's limits (see README.md).
 *
 *   bun parts/post-office/test/live/live.ts --each 2 --only ask-one,burst
 */

import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { parseArgs } from 'util'
import { FakeServer, FakeTransport, testConfig } from '@wstack/common/fake.ts'
import type { PermissionRequest, TransportHandlers } from '@wstack/common/types.ts'
import { createRouter } from '@wstack/router/router.ts'
import type { ManagerService } from '../../agent.ts'
import { PostOffice } from '../../postoffice.ts'
import { AGENTS, makeCases, score, type LiveReply, type LiveStep } from './cases.ts'

const { values: flags } = parseArgs({
  options: {
    each: { type: 'string', default: '1' },
    seed: { type: 'string', default: '1' },
    only: { type: 'string', default: '' },
    model: { type: 'string', default: 'haiku' },
    router: { type: 'string', default: 'sonnet' },
    timing: { type: 'string', default: '{}' },
    out: { type: 'string' },
    list: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
})
if (flags.help) {
  console.log(`bun parts/post-office/test/live/live.ts [options]
  --each N       cases of each family (1)
  --seed N       which cases: the same seed asks the same things (1)
  --only a,b     only these families
  --model M      the agents' model (haiku)
  --router M     the router's model (sonnet)
  --timing JSON  the office's timing, over its defaults
  --out FILE     where each case is written, one JSON object per line
  --list         print the cases and stop`)
  process.exit(0)
}
const cases = makeCases(Number(flags.seed), Number(flags.each), flags.only.split(',').filter(Boolean))
if (flags.list) {
  for (const c of cases) console.log(`${c.id}: ${[...(c.setup ?? []), ...c.steps].map(s => s.text).join(' / ')}  → ${typeof c.expect === 'string' ? c.expect : [c.expect.agent].flat().join(' and ')}${c.must ? `, "${c.must}"` : ''}`)
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), 'wstack-live-'))
const out = resolve(flags.out ?? join(dir, 'results.jsonl'))
const PERSON = '800000000000000001'
const ROOM = 'work'

// Discord, in memory: one person, one channel, and a thread for each case
const server = new FakeServer()
server.addUser(PERSON, 'Sam')
for (const a of AGENTS) server.addUser(a.id, a.name, true)
server.addChannel({ id: ROOM, kind: 'text', name: ROOM, serverId: 's1', serverName: 'Workshop' })

/** Nobody is there to answer a permission card, so it is refused: no case needs one. */
class Alone extends FakeTransport {
  private handlers: TransportHandlers | null = null
  override async start(handlers: TransportHandlers): Promise<void> {
    this.handlers = handlers
    await super.start(handlers)
  }
  override async askPermission(userIds: string[], request: PermissionRequest): Promise<void> {
    await super.askPermission(userIds, request)
    console.log(`  refused a permission: ${request.toolName}: ${request.description}`)
    setTimeout(() => this.handlers?.onPermissionAnswer(request.requestId, false, PERSON, 'Not in this test. Answer without it.', 'Sam'), 100)
  }
}

// the router, asking its real model
let deciding = 0
let routerCost = 0
const decisions: { message: string; wake: string[]; reason?: string }[] = []
const names = (ids: string[]) => ids.map(id => AGENTS.find(a => a.id === id)?.name ?? id)
const router = createRouter(
  { port: 0, model: flags.router, agents: AGENTS.map(a => ({ id: a.id, name: a.name, description: a.does })) },
  undefined, undefined, undefined, undefined,
  event => {
    routerCost += event.used?.costUsd ?? 0
    if ('decision' in event) decisions.push({ message: event.request.message.id, wake: names(event.decision.wake), reason: event.decision.reason })
    else decisions.push({ message: event.pass.message, wake: event.next ? names([event.next]) : [], reason: `passed on: ${event.pass.reason}` })
  },
)
const counted = async <T>(work: Promise<T>): Promise<T> => {
  deciding++
  try {
    return await work
  } finally {
    deciding--
  }
}
const manager: ManagerService = {
  select: request => counted(router.ask(request)),
  preview: request => router.preview(request),
  pass: request => counted(router.pass(request)),
  handovers: agent => router.handovers(agent),
  // no case runs long enough for a loop check (timing.loopCheckEvery)
  loop: async () => {},
  report: async report => {
    console.log(`  ${names([report.agent])[0]}'s turn failed: ${report.error ?? 'no reason given'}`)
    return {}
  },
}

// the post office, and a desk with a real session for each agent
const agentConfig = (id: string) => {
  const { token: _token, stateDir: _stateDir, ...config } = testConfig({
    admins: [PERSON], channels: [ROOM], agents: AGENTS.map(a => a.id).filter(a => a !== id), timing: JSON.parse(flags.timing),
  })
  return config
}
const linkToken = (name: string) => `live-link-${name.toLowerCase()}-0123456789`
const office = new PostOffice({
  dir: join(dir, 'office'),
  mailboxes: AGENTS.map(a => ({ id: a.name.toLowerCase(), config: { ...agentConfig(a.id), token: a.id, stateDir: '' }, linkToken: linkToken(a.name) })),
  transportFor: config => new Alone(server, server.users.get(config.token)!),
  manager,
  log: line => appendFileSync(join(dir, 'office.log'), `${line}\n`),
})
const http = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r, s) => office.server.upgrade(r, s), websocket: { ...office.server.websocket, maxPayloadLength: 128 * 1024 * 1024 } })

/** This machine's environment without what makes a session one of an office's agents. */
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(WSTACK_|DISCORD_|GH_|GITHUB_|CLAUDECODE$|CLAUDE_CODE_(SESSION|CHILD|MESSAGING|EFFORT|ENTRYPOINT)|CLAUDE_REMOTE)/.test(k)))
const desks = AGENTS.map(a => {
  const at = join(dir, a.name.toLowerCase())
  mkdirSync(join(at, 'work'), { recursive: true })
  writeFileSync(join(at, 'work', 'CLAUDE.md'), `You are ${a.name}, one of three agents in an office. What you do: ${a.does}. Keep answers to one short line, from what you know: there are no projects or files here to look at.\n`)
  writeFileSync(join(at, 'agent.json'), JSON.stringify({ ...agentConfig(a.id), stateDir: join(at, 'state'), postOffice: `ws://127.0.0.1:${http.port}/link` }))
  return Bun.spawn(['bun', join(import.meta.dir, '../../../desk/host.ts')], {
    cwd: join(at, 'work'),
    env: { ...clean, WSTACK_STATE_DIR: join(at, 'state'), WSTACK_CONFIG: join(at, 'agent.json'), WSTACK_LINK_TOKEN: linkToken(a.name), WSTACK_PERMISSIONS: 'auto', ANTHROPIC_MODEL: flags.model },
    stdout: Bun.file(join(at, 'desk.log')),
    stderr: Bun.file(join(at, 'desk.err')),
  })
})
async function stop(code: number): Promise<never> {
  for (const d of desks) d.kill()
  // a desk ends its session first; one that hangs is not waited for
  await Promise.race([Promise.all(desks.map(d => d.exited)), Bun.sleep(10_000)])
  for (const d of desks) d.kill('SIGKILL')
  process.exit(code)
}
process.on('SIGINT', () => void stop(130))
process.on('SIGTERM', () => void stop(143))

const states = () => [...office.mailboxes.values()].map(m => m.state())
const round = (n: number) => Math.round(n * 10) / 10

function thread(name: string): string {
  const id = server.id()
  server.addChannel({ id, kind: 'thread', name, parentId: ROOM, parentName: ROOM, serverId: 's1', serverName: 'Workshop' })
  return id
}

/** Says the steps at their times, then waits until nobody has anything left to do. */
async function play(chat: string, steps: LiveStep[]): Promise<{ began: number; settled: boolean }> {
  const began = Date.now()
  for (const step of steps) {
    await Bun.sleep(Math.max(0, began + step.at * 1000 - Date.now()))
    server.post(PERSON, chat, step.text)
  }
  // done: no decision or turn running, and nothing new, for 5 seconds together
  const giveUp = Date.now() + 180_000
  let quietSince = Date.now()
  let seen = server.messages.length
  while (Date.now() - quietSince < 5000) {
    if (Date.now() > giveUp) return { began, settled: false }
    await Bun.sleep(250)
    if (deciding > 0 || server.messages.length !== seen || states().some(s => s.session === 'working')) quietSince = Date.now()
    seen = server.messages.length
  }
  return { began, settled: true }
}

/** What the agents said in a chat. An "(automatic)" line is the office's, not an agent's answer. */
const repliesIn = (chat: string, began: number): LiveReply[] =>
  server.messages.filter(m => m.channelId === chat && m.authorIsBot && !m.content.startsWith('(automatic)')).map(m => ({ by: m.authorName, at: round((m.createdAt - began) / 1000), text: m.content }))

try {
  console.log(`${cases.length} cases, agents on ${flags.model}, router on ${flags.router}, seed ${flags.seed}. Logs: ${dir}`)
  await office.start()
  const deadline = Date.now() + 120_000
  while (!states().every(s => s.linked)) {
    if (Date.now() > deadline || desks.some(d => d.exitCode !== null)) throw new Error(`the agents did not all sign in: see desk.err in ${dir}`)
    await Bun.sleep(250)
  }
  // a session's first turn is slow, which says nothing about the first case
  const warm = thread('warm-up')
  const { began } = await play(warm, [{ at: 0, text: `${AGENTS.map(a => `<@${a.id}>`).join(' ')} hello! Each of you: reply ok, please.` }])
  const up = new Set(repliesIn(warm, began).map(r => r.by))
  if (up.size < AGENTS.length) throw new Error(`no answer to the warm-up from ${AGENTS.filter(a => !up.has(a.name)).map(a => a.name).join(', ')}: see desk.err in ${dir}`)

  const tally = new Map<string, { ok: number; all: number }>()
  const latencies: number[] = []
  for (const c of cases) {
    if (c.setup) await play(thread(`${c.id} before`), c.setup)
    const chat = thread(c.id)
    const decided = decisions.length
    const { began, settled } = await play(chat, c.steps)
    const replies = repliesIn(chat, began)
    const result = score(c, replies)
    if (!settled) Object.assign(result, { ok: false, why: [...result.why, 'still going after 3 minutes'] })
    appendFileSync(out, JSON.stringify({ ...c, ...result, replies, router: decisions.slice(decided) }) + '\n')
    const t = tally.get(c.family) ?? { ok: 0, all: 0 }
    tally.set(c.family, { ok: t.ok + (result.ok ? 1 : 0), all: t.all + 1 })
    if (result.latency !== null) latencies.push(result.latency)
    console.log(`${result.ok ? 'ok ' : 'BAD'} ${c.id}${result.latency === null ? '' : ` (${result.latency} s)`}${result.ok ? '' : `: ${result.why.join('; ')}`}`)
  }

  console.log('')
  for (const [family, t] of tally) console.log(`${family.padEnd(16)} ${t.ok} of ${t.all}`)
  latencies.sort((a, b) => a - b)
  const good = [...tally.values()].reduce((n, t) => n + t.ok, 0)
  console.log(`\n${good} of ${cases.length} good; ${latencies.length ? `median ${latencies[Math.floor(latencies.length / 2)]} s to the first reply; ` : ''}the router's ${decisions.length} decisions cost $${routerCost.toFixed(2)}, the agents' turns come on top.\nEach case: ${out}`)
  await stop(0)
} catch (e) {
  console.error(String(e))
  await stop(1)
}
