#!/usr/bin/env bun
/**
 * The router service: the one part of switchboard that holds a model login. It is given a
 * message written out with the roster of agents (as router.ts writes them), the ids it may name,
 * and the images that go with the message, and answers with the ids of the agents to wake.
 *
 * The manager asks it; nothing else should be able to reach it. It owns the instructions it gives
 * the model, so it cannot be used to ask the model anything else, and it keeps nothing: every
 * request is decided on its own. The images are checked here again for type and size.
 *
 *   SWITCHBOARD_DECIDE_CONFIG=/path/decide.json bun src/decide.ts
 */

import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { checkedImages, type ImageIn } from './attachments.ts'
import { parse, system, type Ask, type RouterConfig } from './router.ts'

export type DecideConfig = {
  port: number
  /** The address to listen on. 127.0.0.1 unless the manager reaches it over a network. */
  host?: string
  /** The model that decides, as the `claude` command line knows it. */
  model: string
  /** Whether the model also says how it reads a message that leans on the ones before it. */
  reading?: boolean
}

/**
 * Asks the model through the `claude` command line, with no tools, nothing from this machine's
 * settings and no session kept. The message goes in as stream-json, so images can go with it.
 */
export async function askModel(model: string, systemPrompt: string, text: string, images: ImageIn[] = []): Promise<string> {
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
  const [out] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  clearTimeout(timer)
  for (const line of out.split('\n').reverse()) {
    let event: { type?: string; result?: unknown; is_error?: boolean }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type !== 'result') continue
    if (event.is_error || typeof event.result !== 'string') break
    return event.result
  }
  throw new Error('the model gave no result')
}

/** For a manager that asks the model itself (when no router service is set). */
export function localAsk(config: RouterConfig): Ask {
  return (text, images) => askModel(config.model, system(config), text, checkedImages(images))
}

/** One decision: the message as router.ts wrote it out, the ids it may name, and its images. */
export type DecideRequest = { prompt: string; ids: string[]; images?: ImageIn[] }

export async function decide(config: DecideConfig, request: DecideRequest, ask = askModel) {
  if (typeof request.prompt !== 'string' || !Array.isArray(request.ids)) throw new Error('a prompt and ids are needed')
  const ids = request.ids.filter((id): id is string => typeof id === 'string').slice(0, 50)
  const answer = await ask(config.model, system(config), request.prompt.slice(0, 60_000), checkedImages(request.images))
  const parsed = parse({ agents: ids.map(id => ({ id, name: id })) } as RouterConfig, answer)
  if (!parsed) throw new Error('the answer was not the JSON asked for')
  return parsed
}

if (import.meta.main) {
  const path = process.env.SWITCHBOARD_DECIDE_CONFIG
  if (!path) {
    console.error('SWITCHBOARD_DECIDE_CONFIG is not set')
    process.exit(1)
  }
  const config = { port: 8766, model: 'sonnet', reading: true, ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<DecideConfig>) } as DecideConfig
  Bun.serve({
    port: config.port,
    hostname: config.host ?? '127.0.0.1',
    // the images that go with a message, base64
    maxRequestBodySize: 128 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'POST' && url.pathname === '/decide') {
        try {
          return Response.json(await decide(config, (await request.json()) as DecideRequest))
        } catch (e) {
          return Response.json({ error: String(e) }, { status: 502 })
        }
      }
      return new Response('switchboard router service', { status: url.pathname === '/' ? 200 : 404 })
    },
  })
  console.error(`switchboard router service: listening on ${config.host ?? '127.0.0.1'}:${config.port}, deciding with ${config.model}`)
}
