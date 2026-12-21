import { describe, expect, test } from 'bun:test'
import { blindGateway, type BlindRun, type GatewayOptions } from './gateway.ts'

function runOf(over: Partial<BlindRun> = {}): BlindRun {
  return { id: 'r1', batch: 'b1', n: 1, prompt: 'find x', harness: 'claude', startedAt: 0, state: 'starting', tokens: { input: 0, output: 0 }, ...over }
}

function setup(run: BlindRun, over: Partial<GatewayOptions> = {}) {
  const upstream: { url: string; headers: Headers; body: string }[] = []
  const reports: unknown[][] = []
  const calls: unknown[] = []
  const logs: string[] = []
  const fakeFetch = (async (url: string, init: RequestInit) => {
    upstream.push({ url, headers: new Headers(init.headers), body: init.body ? new TextDecoder().decode(init.body as ArrayBuffer) : '' })
    const sse = url.includes('/v1/messages')
      ? 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":5}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n'
      : 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":20,"output_tokens":3}}}\n\n'
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' } })
  }) as unknown as typeof fetch
  const handler = blindGateway({
    runFor: t => (t === 'tok' ? run : undefined),
    claudeToken: () => 'claude-oauth',
    codexAuth: () => ({ access_token: 'chatgpt-token', account_id: 'acct-1' }),
    tools: {
      list: () => [{ name: 'web_read' }, { name: 'reply' }, { name: 'fetch_messages' }],
      call: async (name, args) => (calls.push({ name, args }), { content: [{ type: 'text', text: 'page' }] }),
    },
    usage: () => 'week 27%',
    report: async (...a) => void reports.push(a),
    log: l => void logs.push(l),
    upstream: { anthropic: 'https://anthropic.test', chatgpt: 'https://chatgpt.test' },
    fetch: fakeFetch,
    ...over,
  })
  const call = (path: string, init: RequestInit & { token?: string | null; apiKey?: boolean } = {}) => {
    const headers = new Headers(init.headers)
    if (init.token !== null) headers.set(init.apiKey ? 'x-api-key' : 'authorization', init.apiKey ? (init.token ?? 'tok') : `Bearer ${init.token ?? 'tok'}`)
    return handler(new Request(`http://gw${path}`, { ...init, headers }))
  }
  return { call, upstream, reports, calls, logs }
}

describe('blind gateway', () => {
  test('refuses a request without a run token in flight', async () => {
    const g = setup(runOf())
    expect((await g.call('/v1/messages', { method: 'POST', body: '{}', token: null })).status).toBe(401)
    expect((await g.call('/v1/messages', { method: 'POST', body: '{}', token: 'other' })).status).toBe(401)
    expect(g.upstream).toHaveLength(0)
  })

  test("Claude Code's request goes on with the caller's login in place of the run token", async () => {
    const run = runOf()
    const g = setup(run)
    const res = await g.call('/v1/messages?beta=true', { method: 'POST', body: '{"model":"m"}', apiKey: true, headers: { 'anthropic-beta': 'claude-code-20250219' } })
    expect(res.status).toBe(200)
    await res.text()
    await Bun.sleep(10)
    const [u] = g.upstream
    expect(u!.url).toBe('https://anthropic.test/v1/messages?beta=true')
    expect(u!.headers.get('authorization')).toBe('Bearer claude-oauth')
    expect(u!.headers.get('x-api-key')).toBeNull()
    expect(u!.headers.get('anthropic-beta')).toBe('claude-code-20250219,oauth-2025-04-20')
    expect(u!.body).toBe('{"model":"m"}')
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(run.state).toBe('running')
    expect(run.tokens).toEqual({ input: 15, output: 7 })
  })

  test("Codex's request goes to ChatGPT's backend with the caller's token and account", async () => {
    const run = runOf({ harness: 'codex' })
    const g = setup(run)
    const res = await g.call('/backend-api/codex/responses', { method: 'POST', body: '{}' })
    await res.text()
    await Bun.sleep(10)
    expect(g.upstream[0]!.url).toBe('https://chatgpt.test/backend-api/codex/responses')
    expect(g.upstream[0]!.headers.get('authorization')).toBe('Bearer chatgpt-token')
    expect(g.upstream[0]!.headers.get('chatgpt-account-id')).toBe('acct-1')
    expect(run.tokens).toEqual({ input: 20, output: 3 })
  })

  test('only inference passes: profiles, connectors and the other harness are refused', async () => {
    const g = setup(runOf())
    for (const path of ['/api/oauth/profile', '/v1/mcp_servers', '/api/claude_cli_profile', '/backend-api/codex/responses'])
      expect((await g.call(path)).status).toBe(404)
    expect(g.upstream).toHaveLength(0)
    expect((await g.call('/api/hello', { token: null })).status).toBe(200)
  })

  test('the run gets its task, the usage, and only the tools without identity', async () => {
    const g = setup(runOf({ model: 'claude-opus-5-5', effort: 'high' }))
    expect(await (await g.call('/blind/run')).json()).toMatchObject({ id: 'r1', prompt: 'find x', harness: 'claude', model: 'claude-opus-5-5', effort: 'high' })
    expect(await (await g.call('/blind/usage')).json()).toEqual({ usage: 'week 27%' })
    expect(await (await g.call('/blind/tools')).json()).toEqual({ tools: [{ name: 'web_read' }] })
    const ok = await (await g.call('/blind/tools/call', { method: 'POST', body: JSON.stringify({ name: 'web_read', arguments: { url: 'https://a.test' } }) })).json()
    expect(ok).toEqual({ content: [{ type: 'text', text: 'page' }] })
    const refused = await (await g.call('/blind/tools/call', { method: 'POST', body: JSON.stringify({ name: 'reply', arguments: { text: 'hi' } }) })).json()
    expect(refused.isError).toBe(true)
    expect(g.calls).toEqual([{ name: 'web_read', args: { url: 'https://a.test' } }])
  })

  test('the report and transcript come back to the caller', async () => {
    const run = runOf()
    const g = setup(run)
    const form = new FormData()
    form.set('report', '# found x')
    form.set('transcript', new Blob(['{"a":1}\n']), 'transcript.jsonl')
    expect((await g.call('/blind/report', { method: 'POST', body: form })).status).toBe(200)
    const errored = new FormData()
    errored.set('report', '')
    errored.set('error', 'the run ended without writing a report')
    await g.call('/blind/report', { method: 'POST', body: errored })
    expect(g.reports).toEqual([
      [run, '# found x', '{"a":1}\n', undefined],
      [run, '', '', 'the run ended without writing a report'],
    ])
  })
})
