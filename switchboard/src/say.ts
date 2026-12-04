#!/usr/bin/env bun
/**
 * Sends an agent's session a message from a program, where an interactive session would have keys
 * typed into its terminal. Two ways:
 *
 * - through the post office, from any machine, with a program token of its own
 *   (SWITCHBOARD_POST_OFFICE=http://manager:8765, SWITCHBOARD_PROGRAM_TOKEN=...): the token says
 *   which program it is, and --agent which agent it is for. The post office keeps the message until
 *   the agent takes it.
 * - to the agent's own host on the same machine, through its socket (the default)
 *
 *   bun say.ts "text"                   hand the text to the session, as a local message
 *   bun say.ts --from nudge "…"         say which program it comes from (local socket only)
 *   bun say.ts --agent b "…"            which agent, through the post office
 *   bun say.ts --status                 what the session is doing, and what became of the last messages
 */

import { join } from 'path'

const state = process.env.SWITCHBOARD_STATE_DIR ?? join(process.env.HOME ?? '', '.local/state/switchboard')
const unix = join(state, 'host.sock')
const args = process.argv.slice(2)

function take(flag: string): string | undefined {
  const i = args.indexOf(flag)
  if (i < 0) return undefined
  const [, value] = args.splice(i, 2)
  return value
}

const office = process.env.SWITCHBOARD_POST_OFFICE
const token = process.env.SWITCHBOARD_PROGRAM_TOKEN

if (args[0] === '--status') {
  const response = await fetch('http://host/status', { unix })
  console.log(JSON.stringify(await response.json(), null, 2))
} else if (office && token) {
  const agent = take('--agent')
  take('--from')
  if (!agent) {
    console.error('which agent? --agent <id> (the post office knows agents by their desk id)')
    process.exit(2)
  }
  const response = await fetch(new URL('/say', office), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ agent, text: args.join(' ') }),
  })
  const answer = (await response.json().catch(() => ({}))) as { seq?: number; delivered?: boolean; error?: string }
  if (!response.ok) {
    console.error(answer.error ?? `failed (${response.status})`)
    process.exit(1)
  }
  console.log(`sent as #${answer.seq}${answer.delivered ? '' : ' (kept until the agent is back)'}`)
} else {
  const from = take('--from') ?? 'local'
  const text = args.join(' ')
  const response = await fetch('http://host/say', { unix, method: 'POST', body: JSON.stringify({ text, from }), headers: { 'content-type': 'application/json' } })
  const answer = (await response.json()) as { uuid?: string; error?: string }
  if (!response.ok) {
    console.error(answer.error ?? `failed (${response.status})`)
    process.exit(1)
  }
  console.log(`queued as ${answer.uuid}`)
}
