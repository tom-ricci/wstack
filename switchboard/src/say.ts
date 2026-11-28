#!/usr/bin/env bun
/**
 * Talks to a headless agent's host (host.ts) from the same machine, where an interactive session
 * would have keys typed into its terminal.
 *
 *   bun say.ts "text"            hand the text to the session, as a local message
 *   bun say.ts --from nudge "…"  say which program it comes from
 *   bun say.ts --status          what the session is doing, and what became of the last messages
 */

import { join } from 'path'

const state = process.env.SWITCHBOARD_STATE_DIR ?? join(process.env.HOME ?? '', '.local/state/switchboard')
const unix = join(state, 'host.sock')
const args = process.argv.slice(2)

if (args[0] === '--status') {
  const response = await fetch('http://host/status', { unix })
  console.log(JSON.stringify(await response.json(), null, 2))
} else {
  let from = 'local'
  if (args[0] === '--from') {
    from = args[1] ?? from
    args.splice(0, 2)
  }
  const text = args.join(' ')
  const response = await fetch('http://host/say', { unix, method: 'POST', body: JSON.stringify({ text, from }), headers: { 'content-type': 'application/json' } })
  const answer = (await response.json()) as { uuid?: string; error?: string }
  if (!response.ok) {
    console.error(answer.error ?? `failed (${response.status})`)
    process.exit(1)
  }
  console.log(`queued as ${answer.uuid}`)
}
