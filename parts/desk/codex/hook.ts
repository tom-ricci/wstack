#!/usr/bin/env bun
/**
 * wstack-codex-hook <event>: a Codex hook that asks the desk (over codex.sock in WSTACK_STATE_DIR).
 * `stop` is the Stop gate: a turn about to end with messages from people that have no outcome yet
 * goes on once, told which (common/stopgate.ts). Codex gives the hook its input on stdin and reads
 * its decision from stdout; if the desk can't be asked, the turn ends as it would have.
 */

import { join } from 'path'

const event = process.argv[2]
const socket = join(process.env.WSTACK_STATE_DIR ?? join(process.env.HOME ?? '.', '.local', 'state', 'wstack'), 'codex.sock')
const input = await new Response(Bun.stdin.stream()).json().catch(() => ({}))
if (event === 'stop') {
  try {
    const response = await fetch('http://desk/hook/stop', { unix: socket, method: 'POST', body: JSON.stringify(input) } as RequestInit)
    process.stdout.write(JSON.stringify(response.ok ? await response.json() : {}))
  } catch {
    process.stdout.write('{}')
  }
} else process.stdout.write('{}')
