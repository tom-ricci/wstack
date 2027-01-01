/**
 * The Claude Code harness: a headless Claude Code session through the Agent SDK, which runs the
 * CLI in stream-json mode. The desk owns the session's input and reads its output, so the session's
 * state is known: each message handed over has a uuid, and the CLI reports when it is queued,
 * started, completed or cancelled; a turn ends with a result (claude-events.ts). A follow-up that
 * should stop the turn is sent after interrupt(), which stops exactly what was running at that
 * moment: a message enqueued after it is never stopped by it.
 */

import { query } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { readdirSync } from 'fs'
import { join } from 'path'
import { claudeEvents, toolCalls } from './claude-events.ts'
import { curlLooksBlocked, fetchLooksBroken, WEB_READ_HINT } from './web-hint.ts'
import type { Harness, HarnessSession, SessionEvent, StartOptions } from './harness.ts'
import { claudeTelemetryEnv } from './ship-logs.ts'
import { sdkUsage } from './usage.ts'

/** Whether Claude Code has a conversation to continue in this folder (it keeps them by folder). */
function hasConversation(cwd: string): boolean {
  const dir = join(process.env.HOME ?? '', '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  try {
    return readdirSync(dir).some(f => f.endsWith('.jsonl'))
  } catch {
    return false
  }
}

/** The SDK's options for each permission mode (see StartOptions.permissions). */
const MODES = {
  ask: { permissionMode: 'default' as const },
  auto: { permissionMode: 'auto' as const, allowedTools: ['mcp__discord'] },
  bypass: { permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true },
}

/** Tools that ask a person for a decision of their own, not for leave to run something. */
const PERSON_TOOLS = new Set(['ExitPlanMode', 'EnterPlanMode', 'SendToProject', 'SavePlugin'])

function start(o: StartOptions): HarnessSession {
  // the tools are offered here and passed on to the post office
  const server = o.tools.server ?? 'discord'
  const tools = new McpServer({ name: server, version: '0.1.0' }, { capabilities: { tools: { listChanged: true } }, instructions: o.tools.instructions })
  tools.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: o.tools.list() as never }))
  tools.server.setRequestHandler(CallToolRequestSchema, async request =>
    o.tools.call(request.params.name, request.params.arguments as Record<string, unknown> | undefined) as never,
  )

  const hasWebRead = () => o.tools.list().some(t => (t as { name?: string }).name === 'web_read')
  const hint = (hookEventName: 'PostToolUse' | 'PostToolUseFailure') => ({ hookSpecificOutput: { hookEventName, additionalContext: WEB_READ_HINT } })

  /** The model's message each tool call came in: the session reports it before it asks about the call. */
  const steps = new Map<string, string>()
  /** Without the mode it was started with, the session asks about every step, flagged or not. */
  let asksForAll = false

  const session = query({
    prompt: o.input as AsyncIterable<never>,
    options: {
      cwd: o.cwd,
      pathToClaudeCodeExecutable: process.env.CLAUDE_BIN ?? Bun.which('claude') ?? 'claude',
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user', 'project', 'local'],
      // the same tools as an interactive session. An SDK session leaves out the Artifact tools unless
      // CLAUDE_CODE_ARTIFACT is set, and AskUserQuestion, plan mode and SendToProject unless the host
      // takes permission prompts; so it does (canUseTool), in every mode
      // with the office's logs on, its telemetry goes to them (ship-logs.ts)
      env: { ...claudeTelemetryEnv(), ...process.env, CLAUDE_CODE_ARTIFACT: process.env.CLAUDE_CODE_ARTIFACT ?? '1' },
      settings: {
        // a commit or a pull request is the agent's, under its own name and account: no
        // Co-Authored-By, no "Generated with Claude Code", no Claude-Session link. (The guarded git
        // takes out of a commit what gets through anyway: parts/desk/git/prepare-commit-msg.sh.)
        attribution: { commit: '', pr: '', sessionUrl: false },
        // the same, for a Claude Code from before the attribution setting
        includeCoAuthoredBy: false,
        // Claude Code deletes transcripts older than this at every start, 30 days by default. They
        // are the only full record of what an agent was sent and did, so they stay, unless the
        // office's logs have them (ship-logs.ts, clear)
        cleanupPeriodDays: 3650,
        // with handoffs, an idle agent hands off (handoff.ts checkIdle) instead of Claude Code
        // compacting it while idle
        ...(o.handoffs ? { idleCompaction: false } : {}),
      },
      canUseTool: async (toolName: string, input: Record<string, unknown>, ask: { signal: AbortSignal; decisionReason?: string; toolUseID: string; agentID?: string }) => {
        const answer = await o.canUseTool(toolName, input, ask.signal, {
          why: ask.decisionReason,
          step: steps.get(ask.toolUseID) ?? ask.toolUseID,
          agent: ask.agentID,
          person: asksForAll || PERSON_TOOLS.has(toolName),
        })
        return answer.behavior === 'allow' ? answer : { behavior: 'deny' as const, message: answer.message }
      },
      // ask: every tool asks the admins first, as a card on Discord. auto: Claude Code's classifier
      // allows or blocks each action, and what it can't decide asks the admins; the office's own
      // tools are the desk's, so they skip it. bypass: nothing asks. In every mode, plan approval
      // goes to the admins as a card, and a question for a person is turned back to be asked on
      // Discord
      ...MODES[o.permissions],
      // the connectors of the Claude account an agent is signed in to come with it. wstack's own
      // (parts/front-door/connector.ts) is how that account's person talks to the office: an agent
      // would speak as them there, and mark their answers as read. It has the office's own tools
      disallowedTools: ['mcp__claude_ai_wstack'],
      ...(o.resume ? { continue: true } : {}),
      // fast mode (the chart's fast): quicker answers, which use the plan's limits faster
      ...(process.env.WSTACK_FAST === '1' ? { extraArgs: { 'fast-mode': 'on' } } : {}),
      mcpServers: {
        ...Object.fromEntries(Object.entries(o.mcpServers ?? {}).map(([name, s]) => [name, 'url' in s ? { ...s, type: s.type ?? 'http' } : { ...s, type: 'stdio' as const }])),
        [server]: { type: 'sdk', name: server, instance: tools },
      },
      hooks: {
        // compaction stays on as the safety net; after one, the handoff is asked for (or checked)
        ...(o.handoffs ? { PostCompact: [{ hooks: [async () => (o.onCompacted(), {})] }] } : {}),
        // a page that didn't come through (WebFetch refused or broken, a curl blocked): point at
        // web_read, when the office has it (web-hint.ts)
        PostToolUseFailure: [
          {
            matcher: 'WebFetch',
            hooks: [async input => ((input as { is_interrupt?: boolean }).is_interrupt || !hasWebRead() ? {} : hint('PostToolUseFailure'))],
          },
        ],
        PostToolUse: [
          {
            matcher: 'WebFetch|Bash',
            hooks: [
              async input => {
                const i = input as { tool_name?: string; tool_input?: { command?: unknown }; tool_response?: unknown }
                const broken = i.tool_name === 'WebFetch' ? fetchLooksBroken(i.tool_response) : curlLooksBlocked(i.tool_input?.command, i.tool_response)
                return broken && hasWebRead() ? hint('PostToolUse') : {}
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              async input => {
                const i = input as { stop_hook_active?: boolean; session_crons?: unknown }
                return o.onStop(i.stop_hook_active === true, i.session_crons)
              },
            ],
          },
        ],
      },
      stderr: data => process.stderr.write(data),
    },
  })

  // auto mode isn't there for every login and model, and Claude Code falls back to asking for
  // everything without it: say so in the log
  void session.initializationResult().then(
    init => {
      const wanted = MODES[o.permissions].permissionMode
      const mode = (init as { current_permission_mode?: string }).current_permission_mode
      if (!mode || mode === wanted) return
      asksForAll = mode === 'default'
      o.log(`permissions: asked for ${wanted}, but the session runs in ${mode}`)
    },
    () => {},
  )

  async function* events(): AsyncGenerator<SessionEvent> {
    for await (const message of session) {
      for (const id of toolCalls(message)) steps.set(id, (message as { message: { id: string } }).message.id)
      while (steps.size > 500) steps.delete(steps.keys().next().value!)
      yield* claudeEvents(message)
      const m = message as { type?: string; command_uuid?: string; state?: string; subtype?: string }
      // after each step, how full the context is against the compaction threshold
      if (m.type === 'assistant' || m.type === 'result') yield { type: 'step' }
      if (m.type === 'command_lifecycle') yield { type: 'log', line: `${m.command_uuid} ${m.state}` }
      else if (m.type === 'result') yield { type: 'log', line: `turn ended: ${m.subtype}` }
      else if (m.type === 'system' && m.subtype === 'bridge_state') yield { type: 'log', line: `remote control: ${(message as { state?: string }).state}` }
    }
  }

  return {
    events: events(),
    interrupt: async () => (await session.interrupt()) as { still_queued?: string[] } | undefined,
    close: () => session.close(),
    // from the last response's usage and local estimates: no extra model calls
    contextUsage: async () => {
      const u = await session.getContextUsage({ detail: 'summary' })
      return { totalTokens: u.totalTokens, maxTokens: u.maxTokens }
    },
    usage: sdkUsage(session),
    toolsChanged: () => tools.server.sendToolListChanged(),
    raw: session,
  }
}

export const claude: Harness = { name: 'claude', hasConversation, start }
