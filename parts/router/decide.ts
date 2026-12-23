#!/usr/bin/env bun
/**
 * The router service: the one part of wstack that holds a model login. It is given a
 * message written out with the roster of agents (as router.ts writes them), the ids it may name,
 * and the images that go with the message, and answers with the ids of the agents to wake.
 *
 * It also judges whether agents talk in circles (POST /loop, loops.ts).
 *
 * The manager asks it; nothing else should be able to reach it. It owns the instructions it gives
 * the model, so it cannot be used to ask the model anything else, and it keeps nothing: every
 * request is decided on its own. The images are checked here again for type and size.
 *
 *   WSTACK_DECIDE_CONFIG=/path/decide.json bun src/decide.ts
 */

import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { checkedImages, type ImageIn } from '@wstack/common/attachments.ts'
import { LOOP_JUDGE, parseLoop } from './loops.ts'
import { parse, system, type Answer, type Ask, type RouterConfig } from './router.ts'

export type DecideConfig = {
  port: number
  /** The address to listen on. 127.0.0.1 unless the manager reaches it over a network. */
  host?: string
  /** The model that decides, as the `claude` command line knows it. */
  model: string
}

/**
 * Asks the model through the `claude` command line, with no tools, nothing from this machine's
 * settings and no session kept. The message goes in as stream-json, so images can go with it.
 */
export async function askModel(model: string, systemPrompt: string, text: string, images: ImageIn[] = []): Promise<Answer> {
  const content = [{ type: 'text', text }, ...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: i.data } }))]
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
  const proc = Bun.spawn(
    ['claude', '-p', '--model', model, '--system-prompt', systemPrompt, '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', cwd: tmpdir() },
  )
  proc.stdin.write(input)
  proc.stdin.end()
  const timer = setTimeout(() => proc.kill(), 25_000)
  // both read at once: a full stderr pipe would stop claude
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  clearTimeout(timer)
  return readAnswer(model, out, err)
}

/** The answer in what the `claude` command line printed; without one, throws with what it said instead. */
export function readAnswer(model: string, out: string, err = ''): Answer {
  let why = err.trim()
  for (const line of out.split('\n').reverse()) {
    let event: { type?: string; result?: unknown; is_error?: boolean; total_cost_usd?: number; duration_api_ms?: number; usage?: Record<string, unknown> }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type !== 'result') continue
    if (event.is_error || typeof event.result !== 'string') {
      why = typeof event.result === 'string' ? event.result : why
      break
    }
    const n = (v: unknown) => (typeof v === 'number' ? v : 0)
    const u = event.usage ?? {}
    return {
      text: event.result,
      used: {
        model, input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens),
        costUsd: n(event.total_cost_usd), apiMs: n(event.duration_api_ms),
      },
    }
  }
  throw new Error(`the model gave no result${why ? `: ${why.slice(0, 200)}` : ''}`)
}

/** For a manager that asks the model itself (when no router service is set). */
export function localAsk(config: RouterConfig): Ask {
  return (text, images) => askModel(config.model, system(), text, checkedImages(images))
}

/** One decision: the message as router.ts wrote it out, the ids it may name, and its images. */
export type DecideRequest = { prompt: string; ids: string[]; images?: ImageIn[] }

export async function decide(config: DecideConfig, request: DecideRequest, ask: (...args: Parameters<typeof askModel>) => Promise<string | Answer> = askModel) {
  if (typeof request.prompt !== 'string' || !Array.isArray(request.ids)) throw new Error('a prompt and ids are needed')
  const ids = request.ids.filter((id): id is string => typeof id === 'string').slice(0, 50)
  const answer = await ask(config.model, system(), request.prompt.slice(0, 60_000), checkedImages(request.images))
  const { text, used } = typeof answer === 'string' ? { text: answer } as Answer : answer
  const parsed = parse({ agents: ids.map(id => ({ id, name: id })) } as RouterConfig, text)
  if (!parsed) throw new Error('the answer was not the JSON asked for')
  return { ...parsed, ...(used ? { used } : {}) }
}

/** One look at a long exchange among agents (loops.ts wrote it out): is it a loop to be stopped? */
export async function judgeLoop(config: DecideConfig, request: { prompt: string }, ask: (...args: Parameters<typeof askModel>) => Promise<string | Answer> = askModel) {
  if (typeof request.prompt !== 'string') throw new Error('a prompt is needed')
  const answer = await ask(config.model, LOOP_JUDGE, request.prompt.slice(0, 60_000))
  const { text, used } = typeof answer === 'string' ? ({ text: answer } as Answer) : answer
  const parsed = parseLoop(text)
  if (!parsed) throw new Error('the answer was not the JSON asked for')
  return { ...parsed, ...(used ? { used } : {}) }
}

if (import.meta.main) {
  const path = process.env.WSTACK_DECIDE_CONFIG
  if (!path) {
    console.error('WSTACK_DECIDE_CONFIG is not set')
    process.exit(1)
  }
  const config = { port: 8766, model: 'sonnet', ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<DecideConfig>) } as DecideConfig
  Bun.serve({
    port: config.port,
    hostname: config.host ?? '127.0.0.1',
    // the images that go with a message, base64
    maxRequestBodySize: 128 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'POST' && (url.pathname === '/decide' || url.pathname === '/loop')) {
        try {
          const body = await request.json()
          return Response.json(url.pathname === '/loop' ? await judgeLoop(config, body as { prompt: string }) : await decide(config, body as DecideRequest))
        } catch (e) {
          return Response.json({ error: String(e) }, { status: 502 })
        }
      }
      return new Response('wstack router service', { status: url.pathname === '/' ? 200 : 404 })
    },
  })
  console.error(`wstack router service: listening on ${config.host ?? '127.0.0.1'}:${config.port}, deciding with ${config.model}`)
}
