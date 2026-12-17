#!/usr/bin/env bun
/**
 * wstack-codex-hook <event>: the desk's Codex hooks. Codex gives a hook its input on stdin and reads
 * its answer from stdout.
 *
 * - `stop` is the Stop gate, asked of the desk (over codex.sock in WSTACK_STATE_DIR): a turn about to
 *   end with messages from people that have no outcome yet goes on once, told which
 *   (common/stopgate.ts). If the desk can't be asked, the turn ends as it would have.
 * - `post-tool-use` (shell commands only) asks the desk whether the command's curl or wget was
 *   blocked, and if so tells the agent to try web_read (web-hint.ts).
 * - `session-start` gives the session the agent's memory (memory.ts): how to keep it, and its
 *   index, at every start, resume and compaction, as Claude Code does for its agents.
 */

import { join } from 'path'
import { memoryContext } from './memory.ts'

const event = process.argv[2]
const socket = join(process.env.WSTACK_STATE_DIR ?? join(process.env.HOME ?? '.', '.local', 'state', 'wstack'), 'codex.sock')
const input = await new Response(Bun.stdin.stream()).json().catch(() => ({}))
if (event === 'stop' || event === 'post-tool-use') {
  try {
    const response = await fetch(`http://desk/hook/${event}`, { unix: socket, method: 'POST', body: JSON.stringify(input) } as RequestInit)
    process.stdout.write(JSON.stringify(response.ok ? await response.json() : {}))
  } catch {
    process.stdout.write('{}')
  }
} else if (event === 'session-start') {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: memoryContext() } }))
} else process.stdout.write('{}')
