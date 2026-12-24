/**
 * The Codex harness: a Codex session through `codex app-server`, which a program drives over
 * JSON-RPC (rpc.ts). The desk starts or resumes a thread, and every message it hands over either
 * starts a turn or, while one runs, is steered into it (the way Claude Code takes a message at its
 * next step). Each message carries the desk's uuid (clientUserMessageId), and Codex reports it back
 * when the message goes into the conversation, so the desk knows when the agent has read it.
 *
 * What Codex reports becomes the desk's SessionEvents: turns starting and ending (and why they
 * failed, the plan's limit among them), token usage against the model's window (for handoffs),
 * compaction, and the plan's rate limits.
 *
 * The office's tools and the Stop gate reach the desk through a local socket (codex.sock in the
 * state folder): Codex runs `wstack-codex-tools` as an MCP server (tools.ts) and
 * `wstack-codex-hook stop` as its Stop hook (hook.ts), and both ask the desk over the socket. Both
 * are set in Codex's config (the image's /etc/codex/config.toml); the desk trusts its own hooks
 * when it starts, since Codex runs no hook nobody has trusted.
 */

import { randomUUID } from 'crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { ExtraServer } from '../extras.ts'
import type { Harness, HarnessSession, Permissions, SessionEvent, StartOptions } from '../harness.ts'
import { channelTag, type UserMessage } from '../session-host.ts'
import type { Usage } from '../usage.ts'
import { curlLooksBlocked, WEB_READ_HINT } from '../web-hint.ts'
import { Rpc, RpcError, spawnAppServer, type Transport } from './rpc.ts'

/** What marks a hook as the desk's own, to trust at start. */
export const HOOK_COMMAND = 'wstack-codex-hook'

const stateDir = () => process.env.WSTACK_STATE_DIR ?? join(process.env.HOME ?? '.', '.local', 'state', 'wstack')
const threadFile = (dir: string) => join(dir, 'codex-thread')

/** The thread this agent's conversation is, if it has one. */
function savedThread(dir: string): string | null {
  try {
    return readFileSync(threadFile(dir), 'utf8').trim() || null
  } catch {
    return null
  }
}

type TokenUsage = { total: { totalTokens: number }; last: { totalTokens: number; inputTokens: number; outputTokens: number }; modelContextWindow: number | null }
type Window = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null } | null
type RateLimits = { primary: Window; secondary: Window; rateLimitReachedType: string | null }
type Turn = { id: string; status: 'completed' | 'interrupted' | 'failed' | 'inProgress'; error: { message: string; codexErrorInfo: unknown; additionalDetails?: string | null } | null }

export type CodexOptions = {
  /** The state folder: the thread id and the socket live there. */
  stateDir?: string
  /** How to reach the app-server (tests give their own). */
  transport?: () => Transport
  /** The model and its reasoning effort, if not Codex's own default. */
  model?: string
  effort?: string
  /** Fast mode (service_tier fast): quicker answers, which use the plan's limits faster. */
  fast?: boolean
  /** How many subagents at once (besides the agent), and how deep they nest (1: they start none), if not Codex's own defaults. */
  subagents?: number
  subagentDepth?: number
  /** Remote Control (WSTACK_REMOTE_CONTROL): the session can be driven from the ChatGPT app, once a device is paired. */
  remoteControl?: boolean
  /** ChatGPT apps' tools that write and run without asking the admins (WSTACK_CODEX_ALLOWED_APP_TOOLS). */
  allowedAppTools?: AllowedAppTools
}

/** A code that pairs a device (the ChatGPT app) with this agent's Remote Control, typed in the app. */
export type Pairing = { code: string; expiresAt: number; name: string }

type RemoteStatus = { status: 'disabled' | 'connecting' | 'connected' | 'errored'; serverName: string; environmentId: string | null }

/**
 * A thread's approval and sandbox settings for each permission mode (see StartOptions.permissions).
 * Codex asks only for what leaves its sandbox, so the sandbox decides what gets checked:
 * - bypass: no sandbox, and nothing asks but a ChatGPT app's write (an MCP elicitation, the one
 *   prompt let through; codexApps has the exceptions).
 * - auto: the sandbox, and Codex's auto-review decides each step out of it; an app's write still
 *   asks the admins (apps._default.approvals_reviewer "user" in config.toml).
 * - ask: the sandbox, and every step out of it asks the admins.
 * The sandbox lets the agent write its home and /shared (and /tmp, Codex's own default); anything
 * else, the network above all (git push, gh, curl), is a step out of it.
 */
export function threadPermissions(mode: Permissions): { approvalPolicy?: string; approvalsReviewer?: string; sandbox: string; config: Record<string, unknown> } {
  if (mode === 'bypass') {
    // granular as a thread setting needs the app-server's experimental API; as config it doesn't
    return {
      sandbox: 'danger-full-access',
      config: { approval_policy: { granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true } } },
    }
  }
  return {
    approvalPolicy: 'on-request',
    approvalsReviewer: mode === 'auto' ? 'auto_review' : 'user',
    sandbox: 'workspace-write',
    config: { 'sandbox_workspace_write.writable_roots': [process.env.HOME ?? '/home/claude', '/shared'], 'sandbox_workspace_write.network_access': false },
  }
}

/**
 * The chart's MCP servers as a thread's config. Codex asks about an MCP tool that writes even with no
 * sandbox, so with bypass, where nothing asks, their tools are approved ahead.
 */
export function codexServers(servers: Record<string, ExtraServer>, mode: Permissions): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, s]) => [
      `mcp_servers.${name}`,
      { ...('url' in s ? { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) } : s), ...(mode === 'bypass' ? { default_tools_approval_mode: 'approve' } : {}) },
    ]),
  )
}

/** ChatGPT apps' tools that write and needn't ask, by the app's connector id (codex.allowedAppTools in the values). */
export type AllowedAppTools = Record<string, string[]>

/**
 * Those tools as a thread's config: approved ahead, over the system config's rule that an app's
 * write asks. Each is named by itself, so the app's other tools still ask.
 */
export function codexApps(allowed: AllowedAppTools): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(allowed).filter(([, tools]) => tools.length > 0).map(([app, tools]) => [
      `apps.${app}`,
      { tools: Object.fromEntries(tools.map(t => [t, { approval_mode: 'approve' }])) },
    ]),
  )
}

/** The plan's windows as usage.ts knows them: the shorter one is the five-hour window, the longer the week. */
export function codexUsage(r: RateLimits | null | undefined): Usage {
  const windows = [r?.primary, r?.secondary].filter((w): w is NonNullable<Window> => !!w)
  if (!r || windows.length === 0) return { rate_limits_available: false, rate_limits: null }
  const asWindow = (w: NonNullable<Window>) => ({ utilization: w.usedPercent, resets_at: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null })
  const sorted = [...windows].sort((a, b) => (a.windowDurationMins ?? 0) - (b.windowDurationMins ?? 0))
  const short = sorted.find(w => (w.windowDurationMins ?? 0) < 24 * 60)
  const long = sorted.find(w => (w.windowDurationMins ?? 0) >= 24 * 60)
  return { rate_limits_available: true, rate_limits: { five_hour: short ? asWindow(short) : null, seven_day: long ? asWindow(long) : null } }
}

/** When the plan's limit that was reached resets (ms), from the windows that are used up. */
function limitResets(r: RateLimits): number | undefined {
  const full = [r.primary, r.secondary].filter((w): w is NonNullable<Window> => !!w && w.usedPercent >= 100 && !!w.resetsAt)
  if (full.length === 0) return undefined
  return Math.max(...full.map(w => w.resetsAt! * 1000))
}

/** The desk's message as Codex input: its text, and its images. */
function input(m: UserMessage): unknown[] {
  const content = m.message.content
  if (typeof content === 'string') return [{ type: 'text', text: content, text_elements: [] }]
  const out: unknown[] = []
  for (const part of content as { type?: string; text?: string; source?: { type?: string; media_type?: string; data?: string; url?: string } }[]) {
    if (part.type === 'text' && typeof part.text === 'string') out.push({ type: 'text', text: part.text, text_elements: [] })
    else if (part.type === 'image' && part.source?.type === 'base64') out.push({ type: 'image', url: `data:${part.source.media_type};base64,${part.source.data}` })
    else if (part.type === 'image' && part.source?.url) out.push({ type: 'image', url: part.source.url })
  }
  return out
}

/** A queue of events that the session's consumer reads in order. */
class EventQueue {
  private items: SessionEvent[] = []
  private wake: (() => void) | null = null
  private ended = false
  push(e: SessionEvent): void {
    this.items.push(e)
    this.wake?.()
  }
  end(): void {
    this.ended = true
    this.wake?.()
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<SessionEvent> {
    while (true) {
      while (this.items.length) yield this.items.shift()!
      if (this.ended) return
      await new Promise<void>(r => (this.wake = r))
      this.wake = null
    }
  }
}

/**
 * How a turn fails when Codex takes up a new login in the middle of it (wstack login, while the
 * thread runs): Codex drops the rules on which hosts it may reach, which belong to the account, and
 * has none until it next reads its configuration, which the turn itself doesn't do.
 */
const LOGIN_CHANGED = /application network (policy is unavailable|permission was revoked)/

export function codexHarness(options: CodexOptions = {}): Harness {
  const dir = () => options.stateDir ?? stateDir()
  return {
    name: 'codex',
    hasConversation: () => savedThread(dir()) !== null,
    start: o => start(o, { ...options, stateDir: dir() }),
  }
}

function start(o: StartOptions, options: CodexOptions & { stateDir: string }): HarnessSession {
  const events = new EventQueue()
  const emit = (e: SessionEvent) => events.push(e)
  const log = (line: string) => emit({ type: 'log', line })

  const transport =
    options.transport?.() ??
    (() => {
      const spawned = spawnAppServer([process.env.CODEX_BIN ?? Bun.which('codex') ?? 'codex', 'app-server'], process.env, o.log)
      void spawned.exited.then(code => log(`the app-server exited (${code})`))
      return spawned.transport
    })()
  const rpc = new Rpc(transport, o.log)

  let threadId: string | null = null
  /** The turn running, if any. */
  let active: string | null = null
  /** Messages that couldn't go into the running turn: each starts the next turn, in order. */
  const waiting: UserMessage[] = []
  let tokens: TokenUsage | null = null
  let limits: RateLimits | null = null
  let limited = false
  /** The last turn was started again after LOGIN_CHANGED. */
  let restarted = false
  /** Remote Control's last status, when it is on (see pairDevice). */
  let remote: RemoteStatus | null = null
  /** Called once the thread is ready. */
  let ready!: () => void
  const threadReady = new Promise<void>(r => (ready = r))

  // the office's tools and the Stop gate, for wstack-codex-tools and wstack-codex-hook
  mkdirSync(options.stateDir, { recursive: true })
  const socketPath = join(options.stateDir, 'codex.sock')
  rmSync(socketPath, { force: true })
  const socket = Bun.serve({
    unix: socketPath,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === 'POST' ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {}
      if (url.pathname === '/instructions') return new Response(o.tools.instructions)
      if (url.pathname === '/tools/list') return Response.json({ tools: o.tools.list() })
      if (url.pathname === '/tools/call') return Response.json(await o.tools.call(String(body.name), body.arguments as Record<string, unknown> | undefined))
      if (url.pathname === '/hook/stop') return Response.json(await o.onStop(body.stop_hook_active === true, undefined))
      if (url.pathname === '/hook/post-tool-use') return Response.json(webReadHint(body, o.tools.list()))
      return new Response('not found', { status: 404 })
    },
  })

  rpc.onNotification = (method, p) => {
    switch (method) {
      case 'turn/started':
        active = p.turn.id
        break
      case 'item/started':
        if (p.item?.type === 'userMessage' && p.item.clientId) emit({ type: 'lifecycle', uuid: p.item.clientId, state: 'started' })
        else if (p.item?.type === 'contextCompaction') log('compacting')
        break
      case 'item/completed':
        if (p.item?.type === 'userMessage') break
        emit({ type: 'activity' })
        if (p.item?.type === 'contextCompaction') o.onCompacted()
        break
      case 'thread/tokenUsage/updated':
        tokens = p.tokenUsage
        emit({ type: 'step' })
        break
      case 'account/rateLimits/updated': {
        limits = p.rateLimits
        if (limits!.rateLimitReachedType) {
          limited = true
          emit({ type: 'rate-limit', status: 'rejected', ...(limitResets(limits!) ? { resetsAt: limitResets(limits!) } : {}) })
        } else if (limited) {
          limited = false
          emit({ type: 'rate-limit', status: 'allowed' })
        }
        break
      }
      case 'turn/completed': {
        const turn = p.turn as Turn
        if (active === turn.id) active = null
        const info = turn.error?.codexErrorInfo
        const error = turn.error ? `${turn.status}: ${turn.error.message}${typeof info === 'string' ? ` (${info})` : ''}` : turn.status
        if (!active && !restarted && LOGIN_CHANGED.test(turn.error?.message ?? '')) {
          restarted = true
          log(`turn ended: ${error}; the login changed under it, so it starts again`)
          void again(error)
          break
        }
        restarted = false
        emit({ type: 'turn-end', ok: turn.status === 'completed', ...(turn.status === 'completed' ? {} : { error }), ...(info === 'usageLimitExceeded' ? { limit: true } : {}) })
        log(`turn ended: ${turn.status}`)
        // what waited for this turn to end starts the next
        if (!active && waiting.length) void send(waiting.shift()!)
        break
      }
      case 'item/autoApprovalReview/completed': {
        // auto mode's reviewer: what it blocked goes in the log (the agent is told, and goes on)
        const r = p as { review?: { status?: string; rationale?: string | null }; action?: { command?: string; type?: string } }
        if (r.review?.status !== 'approved') log(`auto-review ${r.review?.status}: ${r.action?.command ?? r.action?.type ?? '?'}: ${r.review?.rationale ?? ''}`.slice(0, 500))
        break
      }
      case 'remoteControl/status/changed': {
        // sent to every client, Remote Control on or not
        if (!options.remoteControl) break
        const r = p as RemoteStatus
        if (r.status !== remote?.status) log(`remote control: ${r.status} as "${r.serverName}"`)
        remote = r
        break
      }
      case 'error':
        if (!p.willRetry) log(`error: ${p.error?.message ?? JSON.stringify(p).slice(0, 300)}`)
        break
    }
  }

  // Codex tells the model only that a step was declined, so what it should do about it goes in as a
  // message of its own
  rpc.onRequest = (method, p) =>
    answerRequest(method, p, async (...asked) => {
      const answer = await o.canUseTool(...asked)
      if (answer.behavior === 'deny' && answer.retry) void send(note(answer.message))
      return answer
    })

  /** Hands a message over: it starts a turn, or goes into the one running. */
  async function send(m: UserMessage): Promise<void> {
    await threadReady
    const params = { threadId, input: input(m), clientUserMessageId: m.uuid }
    emit({ type: 'lifecycle', uuid: m.uuid, state: 'queued' })
    try {
      if (active) await rpc.request('turn/steer', { ...params, expectedTurnId: active })
      else {
        const r = await rpc.request<{ turn: { id: string } }>('turn/start', params)
        active ??= r.turn.id
      }
    } catch (e) {
      // the turn ended in between, or can't take it now (a compaction): it starts the next one
      log(`could not hand over ${m.uuid} now (${e instanceof Error ? e.message : e}); it waits for the turn to end`)
      waiting.push(m)
      // no turn to wait for: try again in a moment
      if (!active) setTimeout(() => !active && waiting.length && void send(waiting.shift()!), 2000)
    }
  }

  /** Goes on with what a turn left undone: what it was given is in the thread already. */
  async function again(error: string): Promise<void> {
    // Codex makes its policy again whenever it reads its configuration
    await rpc.request('config/read', {}).catch(e => o.log(`codex: config/read: ${e}`))
    // a message that came meanwhile started a turn, or starts it now
    if (active) return
    if (waiting.length) return send(waiting.shift()!)
    try {
      const r = await rpc.request<{ turn: { id: string } }>('turn/start', { threadId, input: [] })
      active ??= r.turn.id
    } catch (e) {
      log(`could not start the turn again (${e instanceof Error ? e.message : e})`)
      emit({ type: 'turn-end', ok: false, error })
    }
  }

  async function begin(): Promise<void> {
    // Remote Control's methods are in the app-server's experimental API, asked for only when it's on
    const capabilities = options.remoteControl ? { experimentalApi: true } : null
    await rpc.request('initialize', { clientInfo: { name: 'wstack', title: 'wstack desk', version: process.env.WSTACK_OFFICE_VERSION ?? '0.0.0' }, capabilities })
    rpc.notify('initialized')
    await trustOwnHooks(rpc, o.cwd, o.log)
    const permissions = threadPermissions(o.permissions)
    const settings = {
      cwd: o.cwd,
      ...permissions,
      ...(options.model ? { model: options.model } : {}),
      config: {
        ...permissions.config,
        ...(options.effort ? { model_reasoning_effort: options.effort } : {}),
        ...(options.fast ? { service_tier: 'fast' } : {}),
        // the thread's config sets these too (checked against the real app-server in codex.test.ts)
        ...(options.subagents ? { 'agents.max_concurrent_threads_per_session': options.subagents } : {}),
        ...(options.subagentDepth ? { 'agents.max_depth': options.subagentDepth } : {}),
        ...codexServers(o.mcpServers ?? {}, o.permissions),
        ...codexApps(options.allowedAppTools ?? {}),
      },
    }
    const saved = savedThread(options.stateDir)
    if (o.resume && saved) {
      try {
        const r = await rpc.request<{ thread: { id: string } }>('thread/resume', { threadId: saved, excludeTurns: true, ...settings })
        threadId = r.thread.id
        o.log(`codex: resumed thread ${threadId}`)
      } catch (e) {
        o.log(`codex: could not resume thread ${saved} (${e}); starting a new one`)
      }
    }
    if (!threadId) {
      const r = await rpc.request<{ thread: { id: string } }>('thread/start', settings)
      threadId = r.thread.id
      o.log(`codex: started thread ${threadId}`)
    }
    writeFileSync(threadFile(options.stateDir), `${threadId}\n`)
    ready()
    if (options.remoteControl) await enableRemote()
  }

  /**
   * Turns Remote Control on, for this app-server's life (ephemeral: the chart decides at every
   * start, and Codex keeps no preference of its own). Codex then signs the agent's ChatGPT login up
   * for it (enrolls) and keeps a connection open; the app sees this agent once a device is paired.
   */
  async function enableRemote(): Promise<void> {
    try {
      const r = await rpc.request<RemoteStatus>('remoteControl/enable', { ephemeral: true })
      if (r.status !== remote?.status) log(`remote control: ${r.status} as "${r.serverName}"`)
      remote = r
    } catch (e) {
      log(`remote control: could not turn it on (${e instanceof Error ? e.message : e})`)
    }
  }

  /** A code to type in the ChatGPT app, to pair a device with this agent. */
  async function pairDevice(): Promise<Pairing> {
    if (!options.remoteControl) throw new Error('Remote Control is off for this agent (remoteControl in the chart)')
    await threadReady
    if (remote?.status !== 'connected') {
      // not enrolled: the login may be newer than the start (wstack login), and Codex reads it
      // afresh, so Remote Control is turned off and on again to enroll with it
      await rpc.request('remoteControl/disable').catch(() => {})
      await enableRemote()
      // the notifications change it meanwhile
      const status = () => remote?.status
      for (let i = 0; i < 60 && status() !== 'connected' && status() !== 'errored'; i++) await Bun.sleep(500)
    }
    try {
      const r = await rpc.request<{ pairingCode: string; manualPairingCode?: string | null; expiresAt: number }>('remoteControl/pairing/start', { manualCode: true })
      // Codex gives the time in seconds or milliseconds depending on where it came from
      const expiresAt = r.expiresAt < 1e12 ? r.expiresAt * 1000 : r.expiresAt
      log(`remote control: pairing code made, good until ${new Date(expiresAt).toISOString()}`)
      return { code: r.manualPairingCode || r.pairingCode, expiresAt, name: remote?.serverName ?? '' }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // enrollment needs the agent's own ChatGPT login; without one Remote Control stays "errored"
      if (/enrollment|account/i.test(message) && remote?.status !== 'connected')
        throw new Error(`${message} (Remote Control is ${remote?.status ?? 'not on'}: it needs the agent signed in with ChatGPT, wstack login)`)
      throw new Error(message)
    }
  }

  void (async () => {
    try {
      await begin()
    } catch (e) {
      o.log(`codex: could not start (${e})`)
      rpc.close()
      return
    }
    // every message the desk hands over, as it comes
    for await (const m of o.input) void send(m)
  })()
  void rpc.closed.then(() => {
    socket.stop(true)
    events.end()
  })

  return {
    events,
    interrupt: async () => {
      const still_queued = waiting.map(m => m.uuid)
      if (active && threadId) await rpc.request('turn/interrupt', { threadId, turnId: active }).catch(e => o.log(`codex: interrupt: ${e}`))
      return { still_queued }
    },
    close: () => rpc.close(),
    contextUsage: async () => {
      if (!tokens?.modelContextWindow) throw new Error('no token usage yet')
      return { totalTokens: tokens.last.totalTokens, maxTokens: tokens.modelContextWindow }
    },
    usage: async () => {
      const r = await rpc.request<{ rateLimits: RateLimits }>('account/rateLimits/read')
      return codexUsage(r.rateLimits)
    },
    pairDevice,
    raw: rpc,
  }
}

/** Something the desk tells the agent, as a message. */
const note = (text: string): UserMessage => ({
  type: 'user', uuid: randomUUID(), message: { role: 'user', content: channelTag('local', { from: 'wstack' }, text) }, parent_tool_use_id: null, priority: 'next',
})

/**
 * What Codex asks the desk: approvals go to the admins as cards (a ChatGPT app's write among them),
 * questions for a person back to Discord.
 */
export async function answerRequest(method: string, p: any, canUseTool: StartOptions['canUseTool']): Promise<unknown> {
  const ask = async (tool: string, input: Record<string, unknown>) => (await canUseTool(tool, input, new AbortController().signal)).behavior === 'allow'
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return { decision: (await ask('Bash', { command: p.command ?? '', description: p.reason ?? '' })) ? 'accept' : 'decline' }
    case 'item/fileChange/requestApproval':
      return { decision: (await ask('Edit', { description: p.reason ?? 'a change to files' })) ? 'accept' : 'decline' }
    case 'item/tool/requestUserInput': {
      const answer = await canUseTool('AskUserQuestion', { questions: p.questions }, new AbortController().signal)
      const text = answer.behavior === 'deny' ? answer.message : ''
      return { answers: Object.fromEntries((p.questions as { id: string }[]).map(q => [q.id, { answers: [text] }])) }
    }
    case 'mcpServer/elicitation/request': {
      // a ChatGPT app's tool that writes (default_tools_approval_mode "writes" in config.toml)
      // asks first, as an MCP elicitation the desk answers with a card (so does an MCP server's tool
      // set to ask, approval_mode "prompt"). Any other elicitation (a
      // form an MCP server wants filled in) has nobody to fill it in
      const meta = (p._meta ?? {}) as { codex_approval_kind?: string; source?: string; connector_name?: string; tool_name?: string; tool_params?: Record<string, unknown> }
      if (meta.codex_approval_kind !== 'mcp_tool_call') return { action: 'decline', content: null, _meta: null }
      const tool = `${meta.connector_name ?? p.serverName}: ${meta.tool_name ?? 'a tool'}`
      const why = meta.source === 'connector' ? 'a ChatGPT app tool that writes' : 'an MCP tool set to ask first'
      // set to ask a person, whatever it would do
      const answer = await canUseTool(tool, meta.tool_params ?? {}, new AbortController().signal, { why, person: true })
      return { action: answer.behavior === 'allow' ? 'accept' : 'decline', content: answer.behavior === 'allow' ? {} : null, _meta: null }
    }
    case 'item/permissions/requestApproval': {
      // the agent asks for more than its sandbox gives (ask mode; auto mode's reviewer takes these)
      const allow = await ask('Permissions', { description: p.reason ?? 'more access than the sandbox gives', ...p.permissions })
      return { permissions: allow ? Object.fromEntries(Object.entries(p.permissions ?? {}).filter(([, v]) => v)) : {}, scope: 'turn' }
    }
    default:
      throw new Error(`wstack does not answer ${method}`)
  }
}

/**
 * The PostToolUse hook's answer: a shell command whose curl or wget was refused or got a bot check
 * is told about web_read, when the office has it (web-hint.ts). Codex gives the command's output as
 * a string.
 */
export function webReadHint(input: { tool_name?: unknown; tool_input?: unknown; tool_response?: unknown }, tools: unknown[]): object {
  const command = (input.tool_input as { command?: unknown } | undefined)?.command
  if (input.tool_name !== 'Bash' || !curlLooksBlocked(command, input.tool_response)) return {}
  if (!tools.some(t => (t as { name?: string }).name === 'web_read')) return {}
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: WEB_READ_HINT } }
}

/**
 * Codex runs a hook only once someone has trusted it (by its hash). The desk's own hooks (their
 * command is wstack-codex-hook) are trusted here at every start, so a changed hook is too. Any
 * other hook stays as the agent left it.
 */
export async function trustOwnHooks(rpc: Rpc, cwd: string, log: (line: string) => void): Promise<void> {
  try {
    const listed = await rpc.request<{ data: { hooks: { key: string; handlerType: string; command?: string; trustStatus: string; currentHash: string }[] }[] }>('hooks/list', { cwds: [cwd] })
    const ours = listed.data
      .flatMap(e => e.hooks)
      .filter(h => h.handlerType === 'command' && h.command?.includes(HOOK_COMMAND) && h.trustStatus !== 'trusted' && h.trustStatus !== 'managed')
    if (ours.length === 0) return
    const value = Object.fromEntries(ours.map(h => [h.key, { trusted_hash: h.currentHash }]))
    await rpc.request('config/value/write', { keyPath: 'hooks.state', value, mergeStrategy: 'upsert' })
    log(`codex: trusted the desk's hooks (${ours.map(h => h.key).join(', ')})`)
  } catch (e) {
    log(`codex: could not trust the desk's hooks (${e instanceof RpcError ? e.message : e}); the Stop gate is off`)
  }
}

/** A positive whole number from the environment, or undefined. */
const count = (value: string | undefined) => (value && /^[1-9][0-9]*$/.test(value) ? Number(value) : undefined)

export const codex: Harness = codexHarness({
  model: process.env.WSTACK_CODEX_MODEL || undefined,
  effort: process.env.WSTACK_CODEX_EFFORT || undefined,
  fast: process.env.WSTACK_FAST === '1',
  subagents: count(process.env.WSTACK_CODEX_SUBAGENTS),
  subagentDepth: count(process.env.WSTACK_CODEX_SUBAGENT_DEPTH),
  remoteControl: !!process.env.WSTACK_REMOTE_CONTROL,
  allowedAppTools: JSON.parse(process.env.WSTACK_CODEX_ALLOWED_APP_TOOLS || '{}') as AllowedAppTools,
})
