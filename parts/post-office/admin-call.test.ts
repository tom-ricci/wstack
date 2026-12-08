import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const socket = join(mkdtempSync(join(tmpdir(), 'admin-')), 'admin.sock')
const server = Bun.serve({
  unix: socket,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/status') return Response.json([{ id: 'ada' }])
    if (url.pathname === '/restart') return Response.json({ action: 'restarted', got: await request.json() })
    return Response.json({ error: 'nope' }, { status: 400 })
  },
})
afterAll(() => server.stop(true))

// a child process: the server answers in this one while it waits
const call = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'admin-call.ts'), '--socket', socket, ...args], { stdout: 'pipe' })
  const out = await new Response(child.stdout).text()
  return { code: await child.exited, out: JSON.parse(out) }
}

describe("the admin socket, from inside the manager's container", () => {
  test('a call and its answer, as JSON; an error exits 1 with the error', async () => {
    expect(await call('GET', '/status')).toEqual({ code: 0, out: [{ id: 'ada' }] })
    expect(await call('POST', '/restart', '{"agent":"ada"}')).toEqual({ code: 0, out: { action: 'restarted', got: { agent: 'ada' } } })
    expect(await call('POST', '/nothing')).toEqual({ code: 1, out: { error: 'nope' } })
  })

  test('no manager there: said as JSON too', () => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, 'admin-call.ts'), '--socket', '/nonexistent.sock', 'GET', '/status'])
    expect(r.exitCode).toBe(1)
    expect(JSON.parse(r.stdout.toString()).error).toContain("could not reach the manager's admin socket")
  })
})
