#!/usr/bin/env bun
/**
 * The desk: the host of a headless Claude Code session (the Agent SDK, which runs the CLI in
 * stream-json mode).
 *
 * The harness owns the session's input and reads its output, so the session's state is known: each message handed over has a uuid, and the CLI reports when it is queued, started,
 * completed or cancelled; a turn ends with a result. A follow-up that should stop the turn is sent
 * after interrupt(), which stops exactly what was running at that moment: a message enqueued after
 * it is never stopped by it. See session-host.ts for the session side.
 *
 * The harness (Discord, the record, the rules for what reaches the agent) runs in the post office
 * (postoffice.ts), and this process holds no Discord token. It signs in to the post office over
 * its link (config.postOffice), which hands it messages and runs its tool calls, and it keeps only
 * the session (linked.ts).
 *
 * Programs on the same machine (watchers, start scripts) reach the session through a local
 * socket, with say.ts.
 */

import { query, type Query } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { Orders } from '@wstack/post-office/agent.ts'
import { configProblems, loadConfig } from '@wstack/common/config.ts'
import { Handoff, type PrepareOrder } from './handoff.ts'
import { linkedSide, type Side } from './linked.ts'
import { markPlannedExit, startNotices } from './notices.ts'
import { enableRemoteControl } from './remote-control.ts'
import { channelTag, SessionHost } from './session-host.ts'
import { sdkUsage, UsageWatch } from './usage.ts'
import { Store } from '@wstack/common/store.ts'

let connected = false
const log = (line: string) => {
  if (line.startsWith('connected as') || line.startsWith('signed in to the post office')) connected = true
  process.stderr.write(`wstack host: ${line}\n`)
}
process.on('unhandledRejection', e => log(`unhandled rejection: ${e}`))
process.on('uncaughtException', e => log(`uncaught exception: ${e}`))

const config = loadConfig()
const problems = configProblems(config)
for (const problem of problems) log(problem)
if (!config.postOffice) log('no post office: an agent signs in to one ("postOffice" in the config)')
if (!config.postOffice || !config.linkToken) process.exit(1)

// the session's own facts (its timers, Remote Control's session)
const store = new Store(join(config.stateDir, 'record.sqlite'))
let session: Query | null = null
/** Since when this agent is parked for a deploy: its session has ended, and this process waits. */
let parkedAt: number | null = null
let ready: ((id: string, written: boolean) => Promise<void>) | null = null
/** Parked this long with no release (the deploy runner died, say): start again anyway. */
const PARK_LIMIT_MS = 2 * 60 * 60_000

function startAfresh(reason: string): void {
  log(`starting afresh: ${reason}`)
  writeFileSync(join(config.stateDir, 'fresh-start'), reason.replace(/[^\w ,.-]/g, ' '))
  markPlannedExit(config.stateDir)
  setTimeout(() => process.exit(0), 4000)
}

/** Hands a delivery to the session, unless parked (it then waits for the restart). */
function deliver(notification: Parameters<SessionHost['deliver']>[0]): boolean {
  if (parkedAt !== null) {
    log(`parked: not handing over ${notification.meta.kind ?? 'message'} ${notification.meta.message_id ?? ''}`)
    return false
  }
  const uuid = host.deliver(notification)
  log(`handed over ${notification.meta.kind ?? 'message'} ${notification.meta.message_id ?? ''} as ${uuid}`)
  return true
}

/** A program's message, as a local one. */
function say(from: string, text: string): string | null {
  if (parkedAt !== null) return null
  return host.send(channelTag('local', { from }, text), `local ${from}`.trim())
}

// the harness is in the post office: the session's facts go there, where the harness reads them
const side: Side = linkedSide(config, store, log, {
  deliver,
  say: (from, text) => say(from, text) !== null,
  interrupt: () => host.interrupt(session),
  permissionAnswer: (requestId, allow) => host.permissionAnswer(requestId, allow),
  startAfresh,
})
const host = new SessionHost(side.facts, log)
host.asker = request => side.askPermission(request)
host.onRead = messageId => side.markRead(messageId)

// Remote Control, as an interactive session has with --remote-control: the CLI inside the session
// runs its own bridge, under this name (see remote-control.ts)
const remoteName = process.env.WSTACK_REMOTE_CONTROL
async function remoteControl(): Promise<void> {
  if (!remoteName || !session) return
  const on = await enableRemoteControl(session, store, remoteName, log, config.features.handoff)
  if (on === false) setTimeout(() => void remoteControl(), 60_000)
}

// programs on this machine reach the session here (see say.ts)
const socketPath = join(config.stateDir, 'host.sock')
rmSync(socketPath, { force: true })
Bun.serve({
  unix: socketPath,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === '/say') {
      if (parkedAt !== null) return Response.json({ error: 'parked for a deploy: the session has ended, and starts again after the restart' }, { status: 409 })
      const body = (await request.json().catch(() => ({}))) as { text?: string; from?: string }
      if (!body.text?.trim()) return Response.json({ error: 'nothing to say' }, { status: 400 })
      return Response.json({ uuid: say(body.from ?? 'local', body.text) })
    }
    if (url.pathname === '/status') return Response.json(host.status())
    return new Response('not found', { status: 404 })
  },
})

/** Whether Claude Code has a conversation to continue in this folder (it keeps them by folder). */
function hasConversation(cwd: string): boolean {
  const dir = join(process.env.HOME ?? '', '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  try {
    return readdirSync(dir).some(f => f.endsWith('.jsonl'))
  } catch {
    return false
  }
}

// with handoffs, every session starts fresh from the last handoff (but see resume, below)
const handoff = config.features.handoff
  ? new Handoff(
      {
        stateDir: config.stateDir,
        softRatio: config.timing.handoffAt,
        hardRatio: config.timing.handoffNowAt,
        idleMs: config.timing.handoffIdleMs,
        idleTokens: config.timing.handoffIdleTokens,
      },
      {
        send: text => void host.send(channelTag('local', { from: 'wstack' }, text), 'local handoff'),
        interrupt: () => host.interrupt(session),
        restart: reason => {
          log(`restarting: ${reason}`)
          markPlannedExit(config.stateDir)
          setTimeout(() => process.exit(0), 2000)
        },
        park: (order, written) => void park(order, written),
        log,
      },
    )
  : null

/**
 * The handoff for a deploy is written (or its time ran out): end the session, keep holding Discord
 * so messages wait in the record, and tell the manager this agent is ready. The deploy restarts the
 * container; if it does not (it failed, or left this agent alone), the manager's release does.
 */
async function park(order: PrepareOrder, written: boolean): Promise<void> {
  parkedAt = Date.now()
  // the deploy's restart, or the release's, is expected
  markPlannedExit(config.stateDir)
  await side.park().catch(e => log(`park: ${e}`))
  await host.interrupt(session).catch(e => log(`park: interrupt failed: ${e}`))
  session?.close()
  log(`parked for deploy ${order.id}`)
  await ready?.(order.id, written)
  setTimeout(() => {
    log('parked for two hours with no release; starting again')
    process.exit(0)
  }, PARK_LIMIT_MS)
}

function onOrders(orders: Orders): void {
  if (parkedAt !== null) {
    if (orders.releasedAt > parkedAt) {
      log('released after the deploy; starting again from the handoff')
      process.exit(0)
    }
    return
  }
  if (!orders.prepare) return
  if (handoff) handoff.prepare(orders.prepare)
  // without handoffs there is nothing to write: ready at once, and the restart is a resume
  else void ready?.(orders.prepare.id, false)
}

const freshMarker = join(config.stateDir, 'fresh-start')
const fresh = existsSync(freshMarker) ? readFileSync(freshMarker, 'utf8') : null
if (fresh !== null) rmSync(freshMarker, { force: true })
// with handoffs, a restart that did not come from one resumes the conversation once, to have its
// handoff written before anything is lost (see handoff.ts)
const resume = handoff?.shouldResume(hasConversation(process.cwd()), fresh !== null) ?? false

// not connected within two minutes (the post office not up, or DNS down at start, found when the
// cluster's DNS was restarting): exit, so the container starts again, rather than
// wait forever not listening. Only the connection counts: reading what was missed can take longer
// on a big server.
const deadline = setTimeout(() => {
  if (connected) return
  log('could not connect within two minutes; exiting so the container restarts')
  process.exit(1)
}, 120_000)
// started before the session: the tools and their instructions come from the post office
await side.start().catch(e => {
  log(`could not start: ${e}`)
  process.exit(1)
})
clearTimeout(deadline)

// the tools are offered here and passed on to the post office
const tools = new McpServer({ name: 'discord', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: side.instructions() })
tools.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: side.tools() }))
tools.server.setRequestHandler(CallToolRequestSchema, async request =>
  side.call(request.params.name, request.params.arguments as Record<string, unknown> | undefined),
)

session = query({
  prompt: host.input() as AsyncIterable<never>,
  options: {
    cwd: process.cwd(),
    pathToClaudeCodeExecutable: process.env.CLAUDE_BIN ?? Bun.which('claude') ?? 'claude',
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    // the same tools as an interactive session. An SDK session leaves out the Artifact tools unless
    // CLAUDE_CODE_ARTIFACT is set, and AskUserQuestion, plan mode and SendToProject unless the host
    // takes permission prompts; so it does (canUseTool), in every mode
    env: { ...process.env, CLAUDE_CODE_ARTIFACT: process.env.CLAUDE_CODE_ARTIFACT ?? '1' },
    // with handoffs, an idle agent hands off (handoff.ts checkIdle) instead of Claude Code
    // compacting it while idle
    ...(handoff ? { settings: { idleCompaction: false } } : {}),
    canUseTool: (toolName: string, input: Record<string, unknown>, { signal }: { signal: AbortSignal }) => host.canUseTool(toolName, input, signal),
    // with WSTACK_PERMISSIONS=ask every tool asks the admins first, as a card on Discord.
    // Otherwise nothing asks, and only what needs a person reaches canUseTool: plan approval goes
    // to the admins as a card, and a question for a person is turned back to be asked on Discord
    ...(process.env.WSTACK_PERMISSIONS === 'ask'
      ? { permissionMode: 'default' as const }
      : { permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true }),
    // the conversation goes on across restarts, unless the manager asked for a fresh one (or
    // there has never been one: continuing nothing is an error). An agent moving over from an
    // interactive session continues that one
    ...(resume || (!handoff && fresh === null && (store.getFact('hook_seen') !== null || hasConversation(process.cwd()))) ? { continue: true } : {}),
    mcpServers: { discord: { type: 'sdk', name: 'discord', instance: tools } },
    hooks: {
      // compaction stays on as the safety net; after one, the handoff is asked for (or checked)
      ...(handoff ? { PostCompact: [{ hooks: [async () => (handoff.onCompacted(), {})] }] } : {}),
      Stop: [
        {
          hooks: [
            async input => {
              const i = input as { stop_hook_active?: boolean; session_crons?: unknown }
              host.rememberCrons(i.session_crons)
              return side.stopGate(i.stop_hook_active === true).catch(e => {
                log(`stop gate: ${e}`)
                return {}
              })
            },
          ],
        },
      ],
    },
    stderr: data => process.stderr.write(data),
  },
})

// how much of the plan is used, on every message (usage.ts): asked of the session every few minutes
const askUsage = sdkUsage(session)
if (askUsage) {
  const usage = new UsageWatch(askUsage, log)
  usage.start()
  host.usage = () => usage.text()
} else log('usage: the SDK has no usage call under the name usage.ts knows; messages go without it')

if (fresh !== null) void side.announceFreshStart(`${Date.now()}:${fresh}`).catch(e => log(`fresh start notice: ${e}`))
if (handoff) setInterval(() => handoff.checkIdle(host.probe().status === 'busy'), 60_000)
ready = side.orders(onOrders)
log('ready')
// a resumed session writes its handoff first; a fresh one reads the latest
if (resume) handoff!.askAfterResume()
else {
  const handed = handoff?.startNotice()
  if (handed) host.send(channelTag('local', { from: 'wstack' }, handed), 'local handoff')
}
// the timers the agent had before this restart, which do not survive one headless. after any
// restart, a requested fresh start too: its first Stop hook would otherwise overwrite the list
const crons = host.cronNotice()
if (crons) host.send(channelTag('local', { from: 'wstack' }, crons), 'local wstack')
// what changed since the last start: the office updated, the machine restarted, or a restart the
// desk didn't choose (notices.ts)
let notices: string[] = []
try {
  notices = startNotices({ stateDir: config.stateDir, version: process.env.WSTACK_OFFICE_VERSION, changelog: process.env.WSTACK_CHANGELOG })
} catch (e) {
  log(`notices: ${e}`)
}
if (notices.length) host.send(channelTag('local', { from: 'wstack' }, notices.join('\n\n')), 'local notice')
void remoteControl()

let checkingUsage = false
try {
  for await (const message of session) {
    host.observe(message)
    if (handoff) {
      const t = (message as { type?: string }).type
      if (t === 'result') handoff.onTurnEnd()
      // after each step, how full the context is against the compaction threshold (from the last
      // response's usage and local estimates: no extra model calls)
      if ((t === 'assistant' || t === 'result') && !checkingUsage) {
        checkingUsage = true
        void session
          .getContextUsage({ detail: 'summary' })
          .then(u => {
            // the model's own window, so the marks follow whatever model the agent runs
            return handoff.onUsage(u.totalTokens, u.maxTokens, host.probe().status === 'busy')
          })
          .catch(e => log(`handoff: could not read the context usage (${e})`))
          .finally(() => (checkingUsage = false))
      }
    }
    const m = message as { type?: string; command_uuid?: string; state?: string; subtype?: string }
    if (m.type === 'command_lifecycle') log(`${m.command_uuid} ${m.state}`)
    else if (m.type === 'result') log(`turn ended: ${m.subtype}`)
    else if (m.type === 'system' && m.subtype === 'bridge_state') log(`remote control: ${(message as { state?: string }).state}`)
  }
} catch (e) {
  // closing the session to park ends it this way too
  if (parkedAt === null) throw e
}

// parked: the session was ended on purpose, and this process waits for the restart or a release
if (parkedAt !== null) {
  log('the session ended; parked until the deploy restarts this container')
} else {
  log('the session ended')
  await side.stop()
  process.exit(0)
}
