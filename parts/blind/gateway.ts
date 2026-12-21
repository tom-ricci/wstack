/**
 * The blind runs' gateway: what a blind run (run.ts) reaches, and the only thing in the office it
 * can. It runs in the caller's desk, next to the caller's own login, and serves the caller's runs:
 *
 * - The model, on the caller's login. A blind pod holds no login: Claude Code there is given the
 *   gateway as its API and the run's token as its API key, and Codex the gateway as a model
 *   provider with the token as its key. The gateway checks the token, puts the caller's current
 *   login in its place, and passes the request on: Claude Code's to api.anthropic.com, as the
 *   caller's OAuth token; Codex's to ChatGPT's Codex backend, as the caller's ChatGPT token and
 *   account. The login is read where the caller's own harness keeps it, at every request, so the
 *   gateway never refreshes it (a second refresher could rotate the refresh token and sign the
 *   caller out) and never copies it.
 * - Only inference passes. With an API key Claude Code asks for no profile and no claude.ai
 *   connectors, so the run never learns whose account it is; anything else is refused here anyway.
 * - The run's task (GET /blind/run), the office's tools that carry no identity (web_read; the
 *   plan's usage), and where its report goes when it's done (POST /blind/report).
 *
 * Each response's token counts are added to the run's, for the caller's blind_status.
 */

export type BlindHarness = 'claude' | 'codex'

/** A run the gateway serves: one pod, one task. */
export type BlindRun = {
  id: string
  /** The batch it belongs to, and its number there (1-based). */
  batch: string
  n: number
  prompt: string
  harness: BlindHarness
  model?: string
  effort?: string
  fast?: boolean
  startedAt: number
  state: 'starting' | 'running' | 'done' | 'failed' | 'stopped'
  tokens: { input: number; output: number }
  /** Set when it ends: why, if it failed. */
  error?: string
}

export type CodexAuth = { access_token: string; account_id: string }

export type GatewayOptions = {
  /** The run a token belongs to (only runs in flight). */
  runFor(token: string): BlindRun | undefined
  /** The caller's current Claude login (an OAuth access token). */
  claudeToken(): string
  /** The caller's current ChatGPT login. */
  codexAuth(): CodexAuth
  /**
   * The office's tools (the caller's list), and calling one as the caller. Only BLIND_TOOLS pass,
   * and not the office's instructions for them, which describe the office. A call's answer goes
   * back as the post office gives it, files (web_read's page) included, for the run to keep.
   */
  tools: { list(): unknown[]; call(name: string, args: Record<string, unknown> | undefined): Promise<unknown> }
  /** The plan's usage, as agents see it on every message, or null. */
  usage(): string | null
  /** A run's report (and transcript) came back; error: why it ended without a proper one. */
  report(run: BlindRun, report: string, transcript: string, error?: string): Promise<void>
  log(line: string): void
  /** For tests: where the model's APIs are, and how to reach them. */
  upstream?: { anthropic?: string; chatgpt?: string }
  fetch?: typeof fetch
}

/** The office's tools that carry no identity, the only ones a blind run gets. */
export const BLIND_TOOLS = new Set(['web_read'])

const json = (status: number, body: unknown) => Response.json(body, { status })
const OAUTH_BETA = 'oauth-2025-04-20'

/** The run token a request carries: Claude Code sends it as its API key, Codex as a bearer token. */
function tokenOf(req: Request): string | null {
  return req.headers.get('x-api-key') ?? req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? null
}

/**
 * Adds a streamed (or plain) response's token counts to the run's: Anthropic's message_start and
 * message_delta usage, the Responses API's response.completed usage. Reads a copy of the body.
 */
async function countTokens(body: ReadableStream<Uint8Array>, run: BlindRun): Promise<void> {
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) text += decoder.decode(chunk, { stream: true })
  const docs = text.includes('data:')
    ? text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim())
    : [text]
  for (const doc of docs) {
    let o: Record<string, any>
    try {
      o = JSON.parse(doc)
    } catch {
      continue
    }
    // Anthropic: message_start carries the input, message_delta the output so far (cumulative)
    const usage = o.type === 'message_start' ? o.message?.usage : o.type === 'message_delta' ? o.usage : o.type === 'message' ? o.usage : null
    if (usage) {
      if (o.type !== 'message_delta') run.tokens.input += (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
      if (o.type !== 'message_start') run.tokens.output += usage.output_tokens ?? 0
    }
    // Responses API (Codex)
    const r = o.type === 'response.completed' ? o.response?.usage : null
    if (r) {
      run.tokens.input += r.input_tokens ?? 0
      run.tokens.output += r.output_tokens ?? 0
    }
  }
}

export function blindGateway(o: GatewayOptions): (req: Request) => Promise<Response> {
  const anthropic = o.upstream?.anthropic ?? 'https://api.anthropic.com'
  const chatgpt = o.upstream?.chatgpt ?? 'https://chatgpt.com'
  const doFetch = o.fetch ?? fetch

  async function forward(req: Request, run: BlindRun, url: URL): Promise<Response> {
    const headers = new Headers(req.headers)
    for (const h of ['x-api-key', 'authorization', 'host', 'content-length', 'connection']) headers.delete(h)
    let target: string
    if (run.harness === 'claude' && url.pathname.startsWith('/v1/messages')) {
      headers.set('authorization', `Bearer ${o.claudeToken()}`)
      const beta = (headers.get('anthropic-beta') ?? '').split(',').map(s => s.trim()).filter(Boolean)
      if (!beta.includes(OAUTH_BETA)) beta.push(OAUTH_BETA)
      headers.set('anthropic-beta', beta.join(','))
      target = anthropic
    } else if (run.harness === 'codex' && url.pathname.startsWith('/backend-api/codex/')) {
      const auth = o.codexAuth()
      headers.set('authorization', `Bearer ${auth.access_token}`)
      headers.set('chatgpt-account-id', auth.account_id)
      target = chatgpt
    } else {
      o.log(`blind ${run.id}: refused ${req.method} ${url.pathname}`)
      return json(404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } })
    }
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer()
    const res = await doFetch(target + url.pathname + url.search, { method: req.method, headers, body })
    const out = new Headers(res.headers)
    // fetch has already decoded the body
    out.delete('content-encoding')
    out.delete('content-length')
    if (!res.body) return new Response(null, { status: res.status, headers: out })
    const [toRun, toCount] = res.body.tee()
    void countTokens(toCount, run).catch(e => o.log(`blind ${run.id}: could not count tokens (${e})`))
    return new Response(toRun, { status: res.status, headers: out })
  }

  return async req => {
    const url = new URL(req.url)
    // Claude Code checks it can reach its API before it starts
    if (url.pathname === '/api/hello') return new Response('ok')
    const token = tokenOf(req)
    const run = token ? o.runFor(token) : undefined
    if (!run) return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    if (run.state === 'starting') run.state = 'running'

    if (url.pathname === '/blind/run' && req.method === 'GET')
      return json(200, { id: run.id, prompt: run.prompt, harness: run.harness, model: run.model, effort: run.effort, fast: run.fast })
    if (url.pathname === '/blind/usage' && req.method === 'GET') return json(200, { usage: o.usage() })
    if (url.pathname === '/blind/tools' && req.method === 'GET')
      return json(200, { tools: o.tools.list().filter(t => BLIND_TOOLS.has((t as { name?: string }).name ?? '')) })
    if (url.pathname === '/blind/tools/call' && req.method === 'POST') {
      const { name, arguments: args } = (await req.json().catch(() => ({}))) as { name?: string; arguments?: Record<string, unknown> }
      if (!name || !BLIND_TOOLS.has(name)) return json(200, { isError: true, content: [{ type: 'text', text: `No tool ${name}` }] })
      return json(200, await o.tools.call(name, args))
    }
    if (url.pathname === '/blind/report' && req.method === 'POST') {
      const form = await req.formData()
      const report = form.get('report')
      const transcript = form.get('transcript')
      const text = async (v: FormDataEntryValue | null) => (v === null ? '' : typeof v === 'string' ? v : await v.text())
      const error = await text(form.get('error'))
      await o.report(run, await text(report), await text(transcript), error || undefined)
      return json(200, { ok: true })
    }
    return forward(req, run, url)
  }
}
