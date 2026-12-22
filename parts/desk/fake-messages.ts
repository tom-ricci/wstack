/**
 * A fake Anthropic Messages API for testing the Claude harness with the real Claude Code: each
 * request of the conversation (those that offer Bash) is answered with the next step of a script,
 * and kept for the test to look at. Whatever else Claude Code asks for gets a short text.
 */

import type { Script } from './codex/fake-responses.ts'

type Request = { messages?: { role: string; content: string | { type: string; text?: string }[] }[]; tools?: { name?: string }[]; model?: string; stream?: boolean }

export function fakeMessages(script: Script<Request>) {
  const requests: Request[] = []
  let n = 0
  const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url)
      if (req.method !== 'POST' || !url.pathname.startsWith('/v1/messages')) return new Response('not found', { status: 404 })
      const body = (await req.json()) as Request
      if (url.pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 1000 })
      const main = body.tools?.some(t => t.name === 'Bash') ?? false
      if (main) requests.push(body)
      n++
      const next = (main ? script.shift() : undefined) ?? { text: `done ${n}` }
      const step = typeof next === 'function' ? next(body) : next
      if (step.delayMs) await Bun.sleep(step.delayMs)
      const block = 'tool' in step ? { type: 'tool_use', id: `toolu_${n}`, name: step.tool, input: step.args } : { type: 'text', text: step.text }
      const usage = { input_tokens: step.tokens ?? 1000 * n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 }
      const stop_reason = 'tool' in step ? 'tool_use' : 'end_turn'
      const message = { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage }
      if (!body.stream) return Response.json({ ...message, content: [block], stop_reason })
      const stream =
        sse('message_start', { message: { ...message, content: [], stop_reason: null } }) +
        sse('content_block_start', { index: 0, content_block: 'tool' in step ? { ...block, input: {} } : { type: 'text', text: '' } }) +
        sse('content_block_delta', { index: 0, delta: 'tool' in step ? { type: 'input_json_delta', partial_json: JSON.stringify(step.args) } : { type: 'text_delta', text: step.text } }) +
        sse('content_block_stop', { index: 0 }) +
        sse('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } }) +
        sse('message_stop', {})
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) }
}

/** The text of every user message in a request Claude Code made. */
export function claudeUserTexts(request: Request): string[] {
  return (request.messages ?? []).filter(m => m.role === 'user').flatMap(m => (typeof m.content === 'string' ? [m.content] : m.content.map(c => c.text ?? '')))
}
