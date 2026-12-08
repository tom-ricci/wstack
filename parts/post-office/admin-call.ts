#!/usr/bin/env bun
/**
 * One call to the manager's admin socket, from inside the manager's container: what the wstack CLI
 * runs there with kubectl exec, so an admin's orders need no open port and no secret.
 *
 *   bun admin-call.ts [--socket /run/admin/admin.sock] GET /status
 *   bun admin-call.ts POST /restart '{"agent":"ada"}'
 *
 * Prints the manager's answer (JSON) and exits 0, or 1 when the manager answered with an error.
 */

export {}

const args = process.argv.slice(2)
const at = args.indexOf('--socket')
const socket = at >= 0 ? args.splice(at, 2)[1]! : '/run/admin/admin.sock'
const [method, path, body] = args

if (!method || !path?.startsWith('/')) {
  console.error('usage: admin-call.ts [--socket PATH] GET|POST /path [JSON]')
  process.exit(2)
}

try {
  const response = await fetch(`http://manager${path}`, {
    unix: socket,
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
  } as RequestInit)
  const text = await response.text()
  console.log(text.trim() || JSON.stringify({ error: `the manager answered ${response.status}` }))
  process.exit(response.ok ? 0 : 1)
} catch (e) {
  console.log(JSON.stringify({ error: `could not reach the manager's admin socket (${socket}): ${e instanceof Error ? e.message : e}` }))
  process.exit(1)
}
