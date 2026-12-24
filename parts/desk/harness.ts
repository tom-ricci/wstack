/**
 * What the desk (host.ts) needs of whatever runs the agent's session: Claude Code through the
 * Agent SDK today (claude.ts). The desk hands a harness the session's input (SessionHost.input()),
 * its tools and the questions it may ask, and the harness reports what happened as SessionEvents,
 * so the rest of the desk (the queue, usage limits, permission cards, handoffs) is the same for
 * every harness.
 */

import type { ExtraServer } from './extras.ts'
import type { AskContext, UserMessage, PermissionResult } from './session-host.ts'
import type { Usage } from './usage.ts'

/** What a session reports, in the desk's terms. */
export type SessionEvent =
  /** A message the desk sent: queued, started (the agent now has it in front of it), completed or cancelled. */
  | { type: 'lifecycle'; uuid: string; state: string }
  /** The plan's limits: rejected means out of usage until resetsAt (ms), unless overage covers it. */
  | { type: 'rate-limit'; status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number; overage?: boolean }
  /** A turn ended. limit: it ended because the plan ran out of usage. */
  | { type: 'turn-end'; ok: boolean; error?: string; limit?: boolean }
  /** The model said or did something (the session is alive). rateLimited: it was refused for the plan's limit. */
  | { type: 'activity'; rateLimited?: boolean }
  /** A step of the turn finished: a good moment to look at how full the context is. */
  | { type: 'step' }
  /** Something only worth a line in the log. */
  | { type: 'log'; line: string }

/** The office's tools for the agent (the post office's, through the link), and what they come with. */
export type Tools = {
  /** The name the tools go under in the session (mcp__<server>__<tool>): discord unless given. */
  server?: string
  instructions: string
  list(): unknown[]
  call(name: string, args: Record<string, unknown> | undefined): Promise<unknown>
}

export type Permissions = 'bypass' | 'auto' | 'ask'

/** The permission mode WSTACK_PERMISSIONS names: bypass unless it says auto or ask. */
export function permissionsOf(value: string | undefined): Permissions {
  return value === 'auto' || value === 'ask' ? value : 'bypass'
}

/** What the desk gives a harness to start a session with. */
export type StartOptions = {
  cwd: string
  /** The session's input, for as long as it runs. */
  input: AsyncIterable<UserMessage>
  tools: Tools
  /** More MCP servers, by name: the chart's, with their secrets filled in (extras.ts). */
  mcpServers?: Record<string, ExtraServer>
  /** Continue the conversation the folder has (true), or start a new one. */
  resume: boolean
  /**
   * What checks the agent's actions (WSTACK_PERMISSIONS): `bypass`, nothing does; `auto`, the
   * harness's own reviewer (Claude Code's classifier, Codex's auto-review), which hands what it
   * can't decide to the admins; `ask`, every action asks the admins. In every mode a ChatGPT app's
   * write (Codex) asks the admins.
   */
  permissions: Permissions
  /** With handoffs, the desk hands off an idle agent, so the harness doesn't compact it while idle. */
  handoffs: boolean
  /** The session asks before using a tool (or asks a person something); ask is what it says about that. */
  canUseTool(toolName: string, input: Record<string, unknown>, signal: AbortSignal, ask?: AskContext): Promise<PermissionResult>
  /** The turn is about to end: block it to remind the agent of something, or let it end. crons: the session's own timers, if it has any. */
  onStop(alreadyBlocked: boolean, crons: unknown): Promise<{ decision?: 'block'; reason?: string }>
  /** The session's context was compacted. */
  onCompacted(): void
  log(line: string): void
}

/** A running session. */
export type HarnessSession = {
  events: AsyncIterable<SessionEvent>
  /** Stops the turn running. What was handed over and not yet taken in comes back (if the harness knows). */
  interrupt(): Promise<{ still_queued?: string[] } | undefined>
  close(): void
  /** How full the context is, against the model's window. */
  contextUsage(): Promise<{ totalTokens: number; maxTokens: number }>
  /** How much of the plan is used, or null if this harness can't say. */
  usage: (() => Promise<Usage>) | null
  /** A code that pairs a device with the session's Remote Control (Codex: typed in the ChatGPT app). Claude Code needs none. */
  pairDevice?: () => Promise<{ code: string; expiresAt: number; name: string }>
  /** The office's tools changed: an open session reads the list again. Without it, the next session has them. */
  toolsChanged?: () => Promise<void>
  /** The raw session, for what only one harness has (Remote Control). */
  raw: unknown
}

export type Harness = {
  name: string
  /** Whether there is a conversation to continue in this folder. */
  hasConversation(cwd: string): boolean
  start(options: StartOptions): HarnessSession
}
