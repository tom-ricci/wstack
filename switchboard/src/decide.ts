#!/usr/bin/env bun
/**
 * The router service: the one part of switchboard that holds a model login. It is given a
 * message with the roster of agents (as router.ts writes them out) and answers with the ids of
 * the agents to wake, and nothing else.
 *
 * The manager asks it; nothing else should be able to reach it. It keeps no state: every request
 * is decided on its own, and what it was sent is gone once it has answered.
 *
 * What it does with a message's files:
 * - voice memos are transcribed here, by whisper.cpp with a local model, and the transcript is
 *   shown to the model after the message, and handed back so the agents woken for it can read it
 * - images are shown to the model with the message
 * Both are checked again here for type and size, whatever the sender checked.
 *
 *   SWITCHBOARD_DECIDE_CONFIG=/path/decide.json bun src/decide.ts
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { checkedMedia, mediaKind, parse, system, transcriptLines, type Ask, type Media, type RouterConfig, type Transcript } from './router.ts'

export type DecideConfig = {
  port: number
  /** The address to listen on. 127.0.0.1 unless the manager reaches it over a network. */
  host?: string
  /** The model that decides, as the `claude` command line knows it. */
  model: string
  /** Whether the model also says how it reads a message that leans on the ones before it. */
  reading?: boolean
  /** The whisper.cpp model (a ggml .bin). Without it, voice memos are not transcribed. */
  whisperModel?: string
  /** The commands, when they are not on the PATH. */
  whisper?: string
  ffmpeg?: string
}

/** Longest stretch of a voice memo that is transcribed, in seconds. */
const MAX_AUDIO_SECONDS = 300

async function run(argv: string[], ms: number, stdin?: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(argv, { stdin: stdin === undefined ? 'ignore' : 'pipe', stdout: 'pipe', stderr: 'pipe', cwd: tmpdir() })
  if (stdin !== undefined) {
    proc.stdin!.write(stdin)
    proc.stdin!.end()
  }
  const timer = setTimeout(() => proc.kill(), ms)
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  clearTimeout(timer)
  return { code: await proc.exited, out, err }
}

/**
 * Asks the model through the `claude` command line, with no tools, nothing from this machine's
 * settings and no session kept. The message goes in as stream-json, so images can go with it.
 */
export async function askModel(model: string, systemPrompt: string, text: string, images: Media[] = []): Promise<string> {
  const content = [
    { type: 'text', text },
    ...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.type.split(';')[0]!.trim().toLowerCase(), data: i.data } })),
  ]
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
  const argv = ['claude', '-p', '--model', model, '--system-prompt', systemPrompt, '--tools', '', '--strict-mcp-config', '--no-session-persistence']
  const { out } = await run([...argv, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], 20_000, input)
  for (const line of out.split('\n').reverse()) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line) as { type?: string; result?: unknown; is_error?: boolean }
      if (event.type !== 'result') continue
      if (event.is_error || typeof event.result !== 'string') throw new Error('the model gave no result')
      return event.result
    } catch (e) {
      if (e instanceof SyntaxError) continue
      throw e
    }
  }
  throw new Error('the model gave no result')
}

/** What whisper.cpp hears in a voice memo, or null if it could not be read. */
export async function transcribe(config: DecideConfig, memo: Media): Promise<string | null> {
  if (!config.whisperModel) return null
  const dir = mkdtempSync(join(tmpdir(), 'memo-'))
  try {
    writeFileSync(join(dir, 'in'), Buffer.from(memo.data, 'base64'))
    // whatever the memo's format, whisper is given 16 kHz mono wav
    const converted = await run(
      [config.ffmpeg ?? 'ffmpeg', '-nostdin', '-loglevel', 'error', '-t', String(MAX_AUDIO_SECONDS), '-i', join(dir, 'in'), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', join(dir, 'memo.wav')],
      20_000,
    )
    if (converted.code !== 0) return null
    const heard = await run([config.whisper ?? 'whisper-cli', '-m', config.whisperModel, '-f', join(dir, 'memo.wav'), '-nt', '-np', '-t', '4'], 30_000)
    if (heard.code !== 0) return null
    const text = heard.out.replace(/\s+/g, ' ').trim()
    return text ? text.slice(0, 4000) : null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Transcribes the voice memos, then asks the model with the transcripts and the images. */
export async function answer(config: DecideConfig, text: string, media: Media[] | undefined): Promise<{ text: string; transcripts: Transcript[] }> {
  const checked = checkedMedia(media)
  const kind = (m: Media) => mediaKind(m.type, Math.floor((m.data.length * 3) / 4))
  const transcripts: Transcript[] = []
  for (const memo of checked.filter(m => kind(m) === 'audio')) {
    const heard = await transcribe(config, memo).catch(() => null)
    if (heard) transcripts.push({ name: memo.name, text: heard })
  }
  const images = checked.filter(m => kind(m) === 'image')
  const prompt = [text, ...transcriptLines(transcripts)].join('\n')
  return { text: await askModel(config.model, system(config), prompt, images), transcripts }
}

/** For a router that asks the model itself, in the same process (when no router service is set). */
export function localAsk(config: RouterConfig & { whisperModel?: string }): Ask {
  return (text, media) => answer(config, text, media)
}

/** One decision: the ids it may name, and the message as router.ts wrote it out. */
export type DecideRequest = { prompt: string; ids: string[]; media?: Media[] }

export async function decide(config: DecideConfig, request: DecideRequest, ask = answer) {
  if (typeof request.prompt !== 'string' || !Array.isArray(request.ids)) throw new Error('a prompt and ids are needed')
  const ids = request.ids.filter((id): id is string => typeof id === 'string').slice(0, 50)
  const answered = await ask(config, request.prompt.slice(0, 60_000), request.media)
  const parsed = parse({ agents: ids.map(id => ({ id, name: id })) } as RouterConfig, answered.text)
  if (!parsed) throw new Error('the answer was not the JSON asked for')
  return { ...parsed, transcripts: answered.transcripts }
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
    // a few voice memos and images, base64
    maxRequestBodySize: 64 * 1024 * 1024,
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
  console.error(`switchboard router service: listening on ${config.host ?? '127.0.0.1'}:${config.port}, deciding with ${config.model}${config.whisperModel ? ', transcribing voice memos' : ''}`)
}
