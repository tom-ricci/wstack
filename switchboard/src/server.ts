#!/usr/bin/env bun
/**
 * Switchboard as a Claude Code channel: an MCP server that Claude Code starts, which pushes
 * Discord messages into the session and gives the agent tools to act on Discord.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { z } from 'zod'
import { httpManager, pollHandovers, routing } from './agent.ts'
import { configProblems, loadConfig } from './config.ts'
import { Switchboard } from './core.ts'
import { DiscordTransport } from './discord.ts'
import { probeSession } from './probe.ts'
import { loadScenario } from './scenario.ts'
import { Store } from './store.ts'
import { callTool, instructions, toolList } from './tools.ts'
import type { Transport } from './types.ts'

const log = (line: string) => process.stderr.write(`switchboard: ${line}\n`)

// without these the process dies silently on any unhandled rejection
process.on('unhandledRejection', e => log(`unhandled rejection: ${e}`))
process.on('uncaughtException', e => log(`uncaught exception: ${e}`))

// a scenario file stands in for Discord, for trying the harness with a real session (scenario.ts)
const scenario = process.env.SWITCHBOARD_SCENARIO
  ? loadScenario(process.env.SWITCHBOARD_SCENARIO, process.env.SWITCHBOARD_STATE_DIR ?? '/tmp/switchboard-scenario')
  : null
const config = scenario?.config ?? loadConfig()
const problems = configProblems(config)
if (problems.length > 0) {
  for (const problem of problems) log(problem)
  if (!config.token) process.exit(1)
}

const INSTRUCTIONS = instructions(config)

const mcp = new Server(
  { name: 'discord', version: '0.1.0' },
  {
    capabilities: { tools: {}, experimental: { 'claude/channel': {}, 'claude/channel/permission': {} } },
    instructions: INSTRUCTIONS,
  },
)

const recordPath = join(config.stateDir, 'record.sqlite')
// a scenario starts from an empty record every time
if (scenario) for (const suffix of ['', '-wal', '-shm']) rmSync(recordPath + suffix, { force: true })
const store = new Store(recordPath)
const transport: Transport =
  scenario?.transport ?? new DiscordTransport({ token: config.token, servers: config.servers, channels: config.channels, intents: config.intents, log })
/**
 * Where the agent runs in a container that restarts when its session ends (see
 * deploy/agent-entrypoint.sh), a fresh start is something it does to itself: it leaves a marker
 * saying why and ends its own session. The manager only has to say so; it needs no control over
 * the container.
 */
function startAfresh(reason: string): void {
  if (!process.env.SWITCHBOARD_SELF_RESTART) return
  log(`starting afresh: ${reason}`)
  writeFileSync(join(config.stateDir, 'fresh-start'), reason.replace(/[^\w ,.-]/g, ' '))
  // a moment for the line about the failure to reach the chat
  setTimeout(() => void Bun.spawn(['tmux', 'kill-session', '-t', 'agent']).exited, 4000)
}

// the manager, if there is one: its router decides who is woken, and it supervises (it is told
// when this session stops)
const manager = config.router ? httpManager(config.router) : null
const routed = manager ? routing(manager, () => transport.me().id, startAfresh, log) : null

/** Stops the turn this agent's Claude Code is taking, when it runs in a tmux session the harness can reach. */
const tmuxSession = process.env.SWITCHBOARD_TMUX
const interrupter = tmuxSession
  ? async () => {
      const done = Bun.spawn(['tmux', 'send-keys', '-t', tmuxSession, 'Escape'], { stdout: 'ignore', stderr: 'pipe' })
      if ((await done.exited) !== 0) throw new Error(await new Response(done.stderr).text())
    }
  : undefined

const core = new Switchboard({
  config,
  store,
  transport,
  selector: routed?.selector,
  passer: routed?.passer,
  interrupter,
  // in a scenario there is no need; everywhere else Claude Code is asked what the session is doing
  probe: scenario || process.env.SWITCHBOARD_NO_PROBE ? undefined : probeSession,
  report: routed?.report,
  log,
  emit: notification => {
    mcp
      .notification({ method: 'notifications/claude/channel', params: notification })
      .catch(e => log(`failed to hand a message to the session: ${e}`))
  },
  permissionAnswer: (requestId, allow) => {
    void mcp.notification({
      method: 'notifications/claude/channel/permission',
      params: { request_id: requestId, behavior: allow ? 'allow' : 'deny' },
    })
  },
})

mcp.setNotificationHandler(
  z.object({
    method: z.literal('notifications/claude/channel/permission_request'),
    params: z.object({ request_id: z.string(), tool_name: z.string(), description: z.string(), input_preview: z.string() }),
  }),
  async ({ params }) => {
    await core.askPermission({
      requestId: params.request_id,
      toolName: params.tool_name,
      description: params.description,
      inputPreview: params.input_preview,
    })
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList(config) }))

mcp.setRequestHandler(CallToolRequestSchema, async request => callTool(core, request.params.name, request.params.arguments as Record<string, unknown> | undefined))

await mcp.connect(new StdioServerTransport())

// when Claude Code closes the connection, leave Discord too: the bot going offline is how
// people see that this agent is no longer listening
let stopping = false
function shutdown(): void {
  if (stopping) return
  stopping = true
  log('shutting down')
  setTimeout(() => process.exit(0), 2000)
  void core.stop().finally(() => process.exit(0))
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

// wait until Claude Code has finished setting the connection up: a message handed over before
// that could be dropped, and it would already be marked as delivered
await new Promise<void>(resolve => {
  if (mcp.getClientCapabilities()) return resolve()
  mcp.oninitialized = () => resolve()
  setTimeout(resolve, 10_000)
})

core
  .start()
  .then(() => {
    scenario?.begin()
    // started afresh by the manager in place of a session that could not go on
    if (process.env.SWITCHBOARD_FRESH_START) void core.announceFreshStart(process.env.SWITCHBOARD_FRESH_START)
    setInterval(() => void core.tick().catch(e => log(`tick failed: ${e}`)), 1000)
    if (manager && config.features.pass) pollHandovers(core, manager, () => transport.me().id, log)
  })
  .catch(e => {
    log(`could not start: ${e}`)
    process.exit(1)
  })
