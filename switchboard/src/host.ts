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
 * it is never stopped by it. See session-host.ts for the session side.
 *
 * Programs on the same machine (watchers, start scripts) reach the session through a local
 * socket, with say.ts, where an interactive session would have keys typed into its terminal.
 */

import { query, type Query } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { callTool, instructions, makePasser, makeReport, makeSelector, pollHandovers, toolList } from './agent.ts'
import { configProblems, loadConfig } from './config.ts'
import { Switchboard } from './core.ts'
import { DiscordTransport } from './discord.ts'
import { readAccessToken, RemoteMirror, type Bridge } from './remote.ts'
import { channelTag, SessionHost } from './session-host.ts'
import { Store } from './store.ts'

let connected = false
const log = (line: string) => {
  if (line.startsWith('connected as')) connected = true
  process.stderr.write(`switchboard host: ${line}\n`)
}
process.on('unhandledRejection', e => log(`unhandled rejection: ${e}`))
process.on('uncaughtException', e => log(`uncaught exception: ${e}`))

const config = loadConfig()
for (const problem of configProblems(config)) log(problem)
if (!config.token) process.exit(1)

const store = new Store(join(config.stateDir, 'record.sqlite'))
const transport = new DiscordTransport({ token: config.token, servers: config.servers, channels: config.channels, intents: config.intents, log })
const host = new SessionHost(store, log)
let session: Query | null = null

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
  // a message sent after interrupt() is never stopped by it, so the follow-up can go in at once
  interrupter: () => host.interrupt(session),
  // no probe: the host writes the session's state to the record as the CLI reports it, and the
  // harness reads it there at once (a probe is cached for seconds, which is too slow here)
  report: makeReport(config, transport, startAfresh, log),
  permissionAnswer: (requestId, allow) => host.permissionAnswer(requestId, allow),
  log,
  emit: notification => {
    const uuid = host.deliver(notification)
    log(`handed over ${notification.meta.kind ?? 'message'} ${notification.meta.message_id ?? ''} as ${uuid}`)
  },
})
host.asker = request => core.askPermission(request)
host.onRead = messageId => core.markRead(messageId)

// Remote Control, as an interactive session has with --remote-control: the session is mirrored to
// claude.ai/code and the app under this name, and what is typed there comes in as the owner's
const remoteName = process.env.SWITCHBOARD_REMOTE_CONTROL
let remote: RemoteMirror | null = null
if (remoteName) {
  const bridge = (await import('@anthropic-ai/claude-agent-sdk/bridge')) as unknown as Bridge
  remote = new RemoteMirror(bridge, store, remoteName, log, () => readAccessToken())
  remote.onPrompt = content => void host.send(content as string | unknown[], 'remote control')
  remote.onInterrupt = () => void host.interrupt(session)
  remote.controls = {
    setModel: model => session!.setModel(model),
    setMaxThinkingTokens: (tokens, display) => session!.setMaxThinkingTokens(tokens, display),
    applyFlagSettings: settings => session!.applyFlagSettings(settings as never),
    setPermissionMode: mode => session!.setPermissionMode(mode as never),
    stopTask: id => session!.stopTask(id),
    backgroundTasks: id => session!.backgroundTasks(id),
  }
  // what the host hands the session shows in the app as the prompt it is; what came from the app
  // is there already
  host.onStart = (uuid, content, what) => {
    if (what !== 'remote control') remote?.prompt(uuid, typeof content === 'string' ? content : JSON.stringify(content))
  }
}

// the tools run in this process, next to the harness
const LOCAL_NOTE =
  '\n\nA <channel source="local"> message comes from a program on your own machine (a watcher or start script), not from Discord: act on it as its text says; it needs no outcome on Discord.'
const tools = new McpServer({ name: 'discord', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: instructions(config) + LOCAL_NOTE })
tools.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList(config) }))
tools.server.setRequestHandler(CallToolRequestSchema, async request =>
  callTool(core, request.params.name, request.params.arguments as Record<string, unknown> | undefined),
)

// programs on this machine reach the session here (see say.ts)
const socketPath = join(config.stateDir, 'host.sock')
rmSync(socketPath, { force: true })
Bun.serve({
  unix: socketPath,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === '/say') {
      const body = (await request.json().catch(() => ({}))) as { text?: string; from?: string }
      if (!body.text?.trim()) return Response.json({ error: 'nothing to say' }, { status: 400 })
      const uuid = host.send(channelTag('local', { from: body.from ?? 'local' }, body.text), `local ${body.from ?? ''}`.trim())
      return Response.json({ uuid })
    }
    if (url.pathname === '/status') return Response.json(host.status())
    return new Response('not found', { status: 404 })
  },
})

const freshMarker = join(config.stateDir, 'fresh-start')
const fresh = existsSync(freshMarker) ? readFileSync(freshMarker, 'utf8') : null
if (fresh !== null) rmSync(freshMarker, { force: true })

session = query({
  prompt: host.input() as AsyncIterable<never>,
  options: {
    cwd: process.cwd(),
    pathToClaudeCodeExecutable: process.env.CLAUDE_BIN ?? Bun.which('claude') ?? 'claude',
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    // nobody answers a dialog here: the agent asks its questions on Discord, where the people are
    disallowedTools: ['AskUserQuestion'],
    // permission prompts go to the admins as a card when asked for; otherwise nothing prompts
    ...(process.env.SWITCHBOARD_PERMISSIONS === 'ask'
      ? { permissionMode: 'default' as const, canUseTool: (toolName: string, input: Record<string, unknown>, { signal }: { signal: AbortSignal }) => host.canUseTool(toolName, input, signal) }
      : { permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true }),
    // the conversation goes on across restarts, unless the manager asked for a fresh one (or
    // there has never been one: continuing nothing is an error)
    ...(fresh === null && store.getFact('hook_seen') !== null ? { continue: true } : {}),
    mcpServers: { discord: { type: 'sdk', name: 'discord', instance: tools } },
    hooks: {
      Stop: [{ hooks: [async input => host.stop((input as { stop_hook_active?: boolean }).stop_hook_active === true)] }],
    },
    stderr: data => process.stderr.write(data),
  },
})

// not connected to Discord within two minutes (Discord or DNS down at start, found when the
// cluster's DNS was restarting): exit, so the container starts again, rather than wait forever not
// listening. Only the connection counts: reading what was missed can take longer on a big server.
const deadline = setTimeout(() => {
  if (connected) return
  log('could not connect within two minutes; exiting so the container restarts')
  process.exit(1)
}, 120_000)
await core.start().catch(e => {
  log(`could not start: ${e}`)
  process.exit(1)
})
clearTimeout(deadline)
if (fresh !== null) void core.announceFreshStart(`${Date.now()}:${fresh}`)
setInterval(() => void core.tick().catch(e => log(`tick failed: ${e}`)), 1000)
pollHandovers(core, config, transport, log)
log('ready')
void remote?.start()

for await (const message of session) {
  host.observe(message)
  remote?.observe(message)
  const m = message as { type?: string; command_uuid?: string; state?: string; subtype?: string }
  if (m.type === 'command_lifecycle') log(`${m.command_uuid} ${m.state}`)
  else if (m.type === 'result') log(`turn ended: ${m.subtype}`)
}

log('the session ended')
await remote?.stop()
await core.stop()
process.exit(0)
