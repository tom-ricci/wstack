#!/usr/bin/env bun
/**
 * Switchboard as the host of a headless Claude Code session (the Agent SDK, which runs the CLI in
 * stream-json mode). The other way to run is server.ts, a channel inside an interactive Claude
 * Code in tmux.
 *
 * Here the harness owns the session's input and reads its output, so what server.ts has to guess
 * is known: each message handed over has a uuid, and the CLI reports when it is queued, started,
 * completed or cancelled; a turn ends with a result. A follow-up that should stop the turn is sent
 * after interrupt(), which stops exactly what was running at that moment: a message enqueued after
 * it is never stopped by it.
 */

import { query, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { randomUUID } from 'crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { callTool, instructions, makePasser, makeReport, makeSelector, pollHandovers, toolList } from './agent.ts'
import { configProblems, loadConfig } from './config.ts'
import { Switchboard } from './core.ts'
import { DiscordTransport } from './discord.ts'
import { stopGate } from './stopgate.ts'
import { Store } from './store.ts'
import type { Notification } from './types.ts'

const log = (line: string) => process.stderr.write(`switchboard host: ${line}\n`)
process.on('unhandledRejection', e => log(`unhandled rejection: ${e}`))
process.on('uncaughtException', e => log(`uncaught exception: ${e}`))

const config = loadConfig()
for (const problem of configProblems(config)) log(problem)
if (!config.token) process.exit(1)

const store = new Store(join(config.stateDir, 'record.sqlite'))
const transport = new DiscordTransport({ token: config.token, servers: config.servers, channels: config.channels, intents: config.intents, log })

// ---------------------------------------------------------------- the session's input

const waiting: SDKUserMessage[] = []
let wake: (() => void) | null = null
async function* input(): AsyncGenerator<SDKUserMessage> {
  while (true) {
    while (waiting.length > 0) yield waiting.shift()!
    await new Promise<void>(resolve => (wake = resolve))
    wake = null
  }
}
function send(text: string): string {
  const uuid = randomUUID()
  waiting.push({ type: 'user', uuid, message: { role: 'user', content: text }, parent_tool_use_id: null, priority: 'next' } as SDKUserMessage)
  wake?.()
  return uuid
}

/** A delivery as the same <channel> tag Claude Code makes of a channel notification, so the instructions read the same. */
function asChannelTag(n: Notification): string {
  const attrs = Object.entries(n.meta)
    .filter(([key]) => /^[a-z_]+$/.test(key))
    .map(([key, value]) => ` ${key}="${String(value).replace(/["<>\n]/g, ' ')}"`)
    .join('')
  return `<channel source="discord"${attrs}>\n${n.content}\n</channel>`
}

// ---------------------------------------------------------------- what the session is doing

// the record keeps the session's state the way the hook script writes it for an interactive
// session, so the rest of the harness reads it unchanged
let busy = false
let session: Query | null = null
const lifecycle = new Map<string, string>() // uuid -> last state the CLI reported
let interrupting = false
function setSession(state: 'working' | 'idle' | 'failed', error?: string): void {
  const now = Date.now()
  store.setFact('hook_seen', String(now))
  if (state === 'failed') {
    try {
      const before = JSON.parse(store.getFact('session') ?? '{}') as { state?: string; at?: number }
      if (before.state === 'working' && before.at) store.setFact('failed_turn_start', String(before.at))
    } catch {}
  }
  store.setFact('session', JSON.stringify({ state, at: now, hook: true, ...(error ? { error } : {}) }))
}

// ---------------------------------------------------------------- the harness

function startAfresh(reason: string): void {
  log(`starting afresh: ${reason}`)
  writeFileSync(join(config.stateDir, 'fresh-start'), reason.replace(/[^\w ,.-]/g, ' '))
  setTimeout(() => process.exit(0), 4000)
}

const core = new Switchboard({
  config,
  store,
  transport,
  selector: makeSelector(config, log),
  passer: makePasser(config, log),
  // stop exactly what is running now: the follow-up is handed over after this returns
  interrupter: async () => {
    if (!session) return
    interrupting = true
    const receipt = (await session.interrupt()) as { still_queued?: string[] } | undefined
    log(`interrupted; still queued: ${JSON.stringify(receipt?.still_queued ?? [])}`)
  },
  // the session's state is known here, not probed
  probe: async () => ({ status: busy ? 'busy' : 'idle' }),
  report: makeReport(config, transport, startAfresh, log),
  log: line => log(line),
  emit: notification => {
    const uuid = send(asChannelTag(notification))
    log(`handed over ${notification.meta.kind ?? 'message'} ${notification.meta.message_id ?? ''} as ${uuid}`)
  },
})

// ---------------------------------------------------------------- the tools, in this process

const tools = new McpServer({ name: 'discord', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: instructions(config) })
tools.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList(config) }))
tools.server.setRequestHandler(CallToolRequestSchema, async request =>
  callTool(core, request.params.name, request.params.arguments as Record<string, unknown> | undefined),
)

// ---------------------------------------------------------------- the session

const freshMarker = join(config.stateDir, 'fresh-start')
const fresh = existsSync(freshMarker) ? readFileSync(freshMarker, 'utf8') : null
if (fresh !== null) rmSync(freshMarker, { force: true })

session = query({
  prompt: input(),
  options: {
    cwd: process.cwd(),
    pathToClaudeCodeExecutable: process.env.CLAUDE_BIN ?? Bun.which('claude') ?? 'claude',
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    // the conversation goes on across restarts, unless the manager asked for a fresh one (or
    // there has never been one: continuing nothing is an error)
    ...(fresh === null && store.getFact('hook_seen') !== null ? { continue: true } : {}),
    mcpServers: { discord: { type: 'sdk', name: 'discord', instance: tools } },
    hooks: {
      Stop: [
        {
          hooks: [
            async input => {
              const block = stopGate(store, Date.now(), (input as { stop_hook_active?: boolean }).stop_hook_active === true)
              if (block) return block
              return {}
            },
          ],
        },
      ],
    },
    stderr: data => process.stderr.write(data),
  },
})

await core.start()
if (fresh !== null) void core.announceFreshStart(`${Date.now()}:${fresh}`)
setInterval(() => void core.tick().catch(e => log(`tick failed: ${e}`)), 1000)
pollHandovers(core, config, transport, log)
log('ready')

for await (const m of session) {
  const message = m as { type: string; subtype?: string; command_uuid?: string; state?: string; is_error?: boolean; errors?: string[]; result?: string }
  if (message.type === 'command_lifecycle' && message.command_uuid && message.state) {
    lifecycle.set(message.command_uuid, message.state)
    if (lifecycle.size > 500) lifecycle.delete(lifecycle.keys().next().value!)
    if (message.state === 'started' && !busy) {
      busy = true
      setSession('working')
    }
    log(`${message.command_uuid} ${message.state}`)
  } else if (message.type === 'result') {
    busy = false
    const failed = message.subtype !== 'success' && !interrupting
    interrupting = false
    if (failed) setSession('failed', `${message.subtype}${message.errors?.length ? `: ${message.errors.join('; ')}` : ''}`)
    else setSession('idle')
    log(`turn ended: ${message.subtype}`)
  } else if (message.type === 'assistant' || message.type === 'user') {
    store.setFact('alive', String(Date.now()))
  }
}

log('the session ended')
await core.stop()
process.exit(0)
