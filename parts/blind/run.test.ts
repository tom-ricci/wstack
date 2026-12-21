/**
 * The blind runner. The end-to-end test runs it with the real `codex app-server` and a fake model
 * (parts/desk/codex/fake-responses.ts) behind a real gateway: skipped unless CODEX_BIN names a Codex
 * binary and bwrap can hide the image's /etc/codex (a blind pod has none).
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fakeResponses, userTexts } from '../desk/codex/fake-responses.ts'
import { blindGateway, type BlindRun } from './gateway.ts'
import { codexConfig, intro, transcript } from './run.ts'

const CODEX = process.env.CODEX_BIN
const BWRAP = Bun.which('bwrap') !== null && Bun.spawnSync(['bwrap', '--dev-bind', '/', '/', '--tmpfs', '/etc', 'true']).exitCode === 0

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wstack-blind-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('the run', () => {
  test('starts with the task and how it ends, and nothing about the office', () => {
    const text = intro('Find the newest kernel.', 'week 27% (resets Thu 11:00 UTC)')
    expect(text).toEndWith('Find the newest kernel.')
    expect(text).toContain('/report.md')
    expect(text).toContain('Usage of the plan you run on: week 27%')
    expect(text).not.toMatch(/discord|office|wstack|\bagents?\b/i)
  })

  test("Codex's config: the gateway is the only provider, and none of the office's servers", () => {
    const config = codexConfig('http://10.0.0.5:8791', '/home/claude')
    expect(config).toContain('model_provider = "blind"')
    expect(config).toContain('base_url = "http://10.0.0.5:8791/backend-api/codex"')
    expect(config).toContain('env_key = "WSTACK_BLIND_TOKEN"')
    expect(config).toContain('[mcp_servers.tools]')
    expect(config).not.toMatch(/discord|session-start|apps\./)
  })

  test('the transcript is every session log, oldest first', () => {
    const home = tmp()
    const dir = join(home, '.claude', 'projects', '-home-claude')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'b.jsonl'), '{"n":2}\n')
    writeFileSync(join(dir, 'a.jsonl'), '{"n":1}\n')
    utimesSync(join(dir, 'a.jsonl'), 1000, 1000)
    writeFileSync(join(dir, 'notes.txt'), 'not a log')
    expect(transcript('claude', home)).toBe('{"n":1}\n{"n":2}\n')
    expect(transcript('codex', home)).toBe('')
  })
})

describe.skipIf(!CODEX || !BWRAP)('a blind Codex run, end to end', () => {
  test('reads a page with web_read, writes its report, and the report and transcript come back', async () => {
    const root = tmp()
    const home = join(root, 'home')
    const bin = join(root, 'bin')
    for (const d of [home, bin]) mkdirSync(d, { recursive: true })
    for (const [name, file] of [['wstack-codex-hook', 'hook.ts'], ['wstack-codex-tools', 'tools.ts']]) {
      writeFileSync(join(bin, name!), `#!/bin/sh\nexec bun ${join(import.meta.dir, '..', 'desk', 'codex', file!)} "$@"\n`)
      chmodSync(join(bin, name!), 0o755)
    }
    const fake = fakeResponses(
      [
        { tool: 'web_read', args: { url: 'https://example.com' } },
        { tool: 'exec_command', args: { cmd: `printf '# found it\\n' > ${home}/report.md` } },
        { text: 'done' },
      ],
      { requireAuth: true },
    )
    cleanups.push(() => fake.stop())

    const run: BlindRun = { id: 'r1', batch: 'b1', n: 1, prompt: 'Find the example page.', harness: 'codex', model: 'fake-model', startedAt: Date.now(), state: 'starting', tokens: { input: 0, output: 0 } }
    const reports: { report: string; transcript: string; error?: string }[] = []
    const auths: (string | null)[] = []
    const reads: unknown[] = []
    const gateway = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: blindGateway({
        runFor: t => (t === 'run-token' ? run : undefined),
        claudeToken: () => 'unused',
        codexAuth: () => ({ access_token: 'callers-chatgpt-token', account_id: 'acct' }),
        tools: {
          list: () => [
            { name: 'web_read', description: 'Read a page', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
            { name: 'reply', description: 'Send a message', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
          ],
          call: async (_name, args) => (reads.push(args), { content: [{ type: 'text', text: '# Example Domain' }], files: [{ name: 'page.md', data: btoa('# Example Domain') }] }),
        },
        usage: () => 'week 27%',
        report: async (_run, report, transcript, error) => void reports.push({ report, transcript, ...(error ? { error } : {}) }),
        log: () => {},
        // the fake model stands in for ChatGPT's Codex backend
        upstream: { chatgpt: fake.url.replace(/\/v1$/, '') },
        fetch: (async (url: string, init?: RequestInit) => {
          auths.push(new Headers(init?.headers).get('authorization'))
          return fetch(url, init)
        }) as typeof fetch,
      }),
    })
    cleanups.push(() => gateway.stop(true))

    const proc = Bun.spawn(
      ['bwrap', '--dev-bind', '/', '/', '--tmpfs', '/etc/codex', 'bun', join(import.meta.dir, 'run.ts')],
      {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          CODEX_BIN: CODEX!,
          WSTACK_BLIND_GATEWAY: `http://127.0.0.1:${gateway.port}`,
          WSTACK_BLIND_TOKEN: 'run-token',
        },
        stdout: 'inherit',
        stderr: 'pipe',
      },
    )
    const code = await Promise.race([proc.exited, Bun.sleep(120_000).then(() => (proc.kill(), -1))])
    const log = await new Response(proc.stderr).text()
    expect({ code, log: code === 0 ? '' : log }).toEqual({ code: 0, log: '' })

    expect(reports).toHaveLength(1)
    expect(reports[0]!.report).toBe('# found it\n')
    expect(reports[0]!.transcript).toContain('Find the example page.')
    expect(reads).toEqual([{ url: 'https://example.com' }])
    // the model was reached only through the gateway, with the caller's login put in
    expect(auths.length).toBeGreaterThanOrEqual(3)
    expect(new Set(auths)).toEqual(new Set(['Bearer callers-chatgpt-token']))
    const first = userTexts(fake.requests[0]!).join('\n')
    expect(first).toContain('Find the example page.')
    expect(first).toContain('week 27%')
    // only the tools without identity were offered
    const tools = JSON.stringify(fake.requests[0]!.tools)
    expect(tools).toContain('web_read')
    expect(tools).not.toContain('"reply"')
    expect(run.tokens.input).toBeGreaterThan(0)
  }, 150_000)
})
