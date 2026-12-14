/**
 * A fake OpenAI Responses API for testing the Codex harness with the real `codex app-server`: each
 * request Codex makes is answered with the next step of a script (a message, or a call to one of
 * the tools Codex offered), and every request is kept for the test to look at.
 */

export type Step = { text: string; delayMs?: number } | { tool: string; args: Record<string, unknown>; delayMs?: number }

type Request = { input?: unknown[]; tools?: { name?: string; type?: string; tools?: { name?: string }[] }[] }

/** requireAuth: a request without an Authorization header is refused (401), as OpenAI's is. */
export function fakeResponses(script: Step[], options: { requireAuth?: boolean } = {}) {
  const requests: Request[] = []
  /** Each request's Authorization header, refused ones too. */
  const auth: (string | null)[] = []
  let n = 0
  const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      if (!(url.pathname.endsWith('/responses') && req.method === 'POST')) return new Response('not found', { status: 404 })
      auth.push(req.headers.get('authorization'))
      if (options.requireAuth && !req.headers.get('authorization')) return Response.json({ error: { message: 'Missing bearer or basic authentication in header', type: 'invalid_request_error' } }, { status: 401 })
      const body = (await req.json()) as Request
      requests.push(body)
      n++
      const step = script.shift() ?? { text: `done ${n}` }
      if (step.delayMs) await Bun.sleep(step.delayMs)
      const id = `resp_${n}`
      let item: Record<string, unknown>
      if ('tool' in step) {
        // an MCP server's tools come as a namespace (mcp__<server>) with the tools in it
        const namespace = body.tools?.find(t => t.type === 'namespace' && t.tools?.some(f => f.name === step.tool))?.name
        item = { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: step.tool, ...(namespace ? { namespace } : {}), arguments: JSON.stringify(step.args), status: 'completed' }
      } else {
        item = { type: 'message', role: 'assistant', id: `msg_${n}`, status: 'completed', content: [{ type: 'output_text', text: step.text, annotations: [] }] }
      }
      const usage = { input_tokens: 1000 * n, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1000 * n + 10 }
      const stream =
        sse('response.created', { response: { id } }) +
        sse('response.output_item.done', { output_index: 0, item }) +
        sse('response.completed', { response: { id, usage } })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/v1`, requests, auth, stop: () => server.stop(true) }
}

/** The text of every user message in a request Codex made. */
export function userTexts(request: { input?: unknown[] }): string[] {
  return (request.input ?? [])
    .filter((i): i is { role: string; content: { type: string; text?: string }[] } => (i as { role?: string }).role === 'user')
    .flatMap(i => i.content.map(c => c.text ?? ''))
}
