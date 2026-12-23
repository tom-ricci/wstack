#!/usr/bin/env bun
/**
 * The converter: a message's files in, previews out (attachments.ts says what is shown of them).
 *
 * - documents: text by MarkItDown (installed with its pdf, docx, pptx, xlsx and outlook readers
 *   only; nothing that calls out, such as its online speech-to-text)
 * - PDFs: the same, and the first page as an image
 * - voice memos: a transcript by whisper.cpp with a local model, of all of it, however long, made
 *   in pieces, so one that fails part of the way still has what was heard by then
 * - images: a copy no larger than the model takes
 *
 * It holds no login and needs no network: deployed, it has none, and the manager reaches it over a
 * unix socket. It keeps nothing: each file is written to a directory of its own, which is removed
 * once the file is done. Every file is checked here for kind and size again, and given 20 seconds,
 * and all of a message's files 90. Voice memos have no such limit (only each piece has one, for a
 * whisper that hangs): they come last, and the answer is kept alive with spaces until it is there.
 *
 *   WSTACK_CONVERT_CONFIG=/path/convert.json bun src/convert.ts
 */

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { availableParallelism, tmpdir } from 'os'
import { join } from 'path'
import { ALIVE_MS, checkedFiles, extensionOf, FILE_LIMITS, fileKind, type FileIn, type Preview } from '@wstack/common/attachments.ts'

export type ConvertConfig = {
  /** The unix socket to listen on; or a port (on host, 127.0.0.1 unless said). */
  socket?: string
  port?: number
  host?: string
  /** The whisper.cpp model (a ggml .bin). Without it, voice memos get no transcript. */
  whisperModel?: string
  /** The commands, when they are not on the PATH. */
  markitdown?: string
  whisper?: string
  ffmpeg?: string
  ffprobe?: string
  pdftoppm?: string
}

async function run(argv: string[], until: number, gone?: AbortSignal): Promise<{ code: number; out: string; err: string }> {
  const ms = until - Date.now()
  if (ms <= 0 || gone?.aborted) return { code: -1, out: '', err: 'timed out' }
  const proc = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', cwd: tmpdir() })
  let timer: Timer | undefined
  let stop = () => {}
  const late = new Promise<null>(resolve => {
    stop = () => {
      proc.kill(9)
      resolve(null)
    }
    timer = setTimeout(stop, ms)
    // whoever asked is no longer there to be answered
    gone?.addEventListener('abort', stop)
  })
  // at the deadline it is given up on, even if something it started still holds its output open
  const done = await Promise.race([Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]), late])
  clearTimeout(timer)
  gone?.removeEventListener('abort', stop)
  if (!done) return { code: -1, out: '', err: 'timed out' }
  const [out, err, code] = done
  return { code, out, err }
}

/**
 * A voice memo is transcribed this much at a time. A word can be lost where two pieces meet, so
 * they are long: most memos are one piece. Each may take this long, far more than it needs.
 */
const PIECE_SECONDS = 600
const PIECE_MS = 20 * 60_000
/** Several times what a file of talk can hold at the size Discord and FILE_LIMITS let through: only so a made-up one (days of silence take no room) can't fill the disk. */
const MOST_SECONDS = 8 * 3600

class Unavailable extends Error {}

const failed = (what: string, r: { code: number; err: string }) => new Unavailable(r.err === 'timed out' ? 'it took too long' : `${what} failed`)

function cut(text: string, most = FILE_LIMITS.previewChars): { text: string; chars: number } {
  const clean = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
  return { text: clean.slice(0, most), chars: clean.length }
}

/** An image no larger on its longest side than the model takes, as png (or jpeg, if png is too big). */
async function smaller(config: ConvertConfig, input: string, dir: string, until: number): Promise<{ type: string; data: string }> {
  const n = FILE_LIMITS.imagePixels
  const scale = `scale='if(gt(iw,ih),min(${n},iw),-2)':'if(gt(iw,ih),-2,min(${n},ih))'`
  for (const [ext, type] of [['png', 'image/png'], ['jpg', 'image/jpeg']] as const) {
    const out = join(dir, `small.${ext}`)
    const r = await run([config.ffmpeg ?? 'ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-i', input, '-vf', scale, '-frames:v', '1', ...(ext === 'jpg' ? ['-q:v', '3'] : []), out], until)
    if (r.code !== 0) throw failed('reading the image', r)
    const data = readFileSync(out)
    if (data.length <= FILE_LIMITS.imageBytes) return { type, data: data.toString('base64') }
  }
  throw new Unavailable('the image is too large even made smaller')
}

async function text(config: ConvertConfig, input: string, until: number): Promise<{ text: string; chars: number }> {
  const r = await run([config.markitdown ?? 'markitdown', input], until)
  if (r.code !== 0) throw failed('reading the document', r)
  return cut(r.out)
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

/**
 * The cpus this container may use: its limit, where it has one (the chart gives it one), and not
 * the machine's count, which is what the runtime says. Whisper with more threads than that takes
 * half as long again.
 */
export function cpus(max = '/sys/fs/cgroup/cpu.max'): number {
  let limit = Infinity
  try {
    const [quota, period] = readFileSync(max, 'utf8').trim().split(' ').map(Number)
    if (quota! > 0 && period! > 0) limit = Math.ceil(quota! / period!)
  } catch {}
  return Math.max(1, Math.min(8, availableParallelism(), limit))
}

/** What whisper hears in a voice memo, piece by piece, to its end. */
async function transcribe(config: ConvertConfig, input: string, dir: string, gone?: AbortSignal): Promise<{ text: string; heard: number; pieces: number; why?: string }> {
  const split = await run(
    [config.ffmpeg ?? 'ffmpeg', '-nostdin', '-loglevel', 'error', '-t', String(MOST_SECONDS), '-i', input, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'segment', '-segment_time', String(PIECE_SECONDS), join(dir, 'piece%05d.wav')],
    Date.now() + PIECE_MS,
    gone,
  )
  if (split.code !== 0) throw failed('reading the audio', split)
  const pieces = readdirSync(dir).filter(f => /^piece\d+\.wav$/.test(f)).sort()
  const said: string[] = []
  for (const piece of pieces) {
    const heard = await run([config.whisper ?? 'whisper-cli', '-m', config.whisperModel!, '-f', join(dir, piece), '-nt', '-np', '-t', String(cpus())], Date.now() + PIECE_MS, gone)
    if (heard.code !== 0) {
      const why = failed('speech-to-text', heard)
      if (said.length === 0) throw why
      return { text: said.join(' ').trim(), heard: said.length, pieces: pieces.length, why: why.message }
    }
    said.push(heard.out.replace(/\s+/g, ' ').trim())
  }
  return { text: said.join(' ').trim(), heard: said.length, pieces: pieces.length }
}

/** The preview of one file, done by `deadline` at the latest, unless it is a voice memo: that takes as long as it takes. */
export async function convertFile(config: ConvertConfig, file: FileIn, now = Date.now(), deadline = Infinity, gone?: AbortSignal): Promise<Preview> {
  const bytes = Buffer.from(file.data, 'base64')
  const kind = fileKind(file.type, file.name, bytes.length)
  if (!kind) return { index: file.index, error: 'not a kind that is read' }
  const until = Math.min(deadline, now + FILE_LIMITS.perFileMs)
  const dir = mkdtempSync(join(tmpdir(), 'convert-'))
  try {
    const input = join(dir, `in.${extensionOf(file.type, file.name)}`)
    writeFileSync(input, bytes)
    if (kind === 'image') return { index: file.index, image: await smaller(config, input, dir, until) }
    if (kind === 'document') return { index: file.index, ...(await text(config, input, until)) }
    if (kind === 'pdf') {
      const words = await text(config, input, until)
      const page = await run([config.pdftoppm ?? 'pdftoppm', '-png', '-f', '1', '-l', '1', '-scale-to', String(FILE_LIMITS.imagePixels), '-singlefile', input, join(dir, 'page')], until)
      const image = page.code === 0 ? await smaller(config, join(dir, 'page.png'), dir, until).catch(() => undefined) : undefined
      return { index: file.index, ...words, ...(image ? { image } : {}) }
    }
    // a voice memo
    const probe = await run([config.ffprobe ?? 'ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input], until)
    const seconds = Number.parseFloat(probe.out.trim())
    const length = Number.isFinite(seconds) && seconds > 0 ? { seconds: Math.round(seconds) } : {}
    if (!config.whisperModel) return { index: file.index, ...length, error: 'there is no speech-to-text here' }
    const heard = await transcribe(config, input, dir, gone)
    const note = heard.why ? { note: `transcribed the first ${clock(heard.heard * PIECE_SECONDS)} only; then ${heard.why}` } : {}
    if (!heard.text) return { index: file.index, ...length, error: 'no speech was heard' }
    return { index: file.index, ...length, ...cut(heard.text, FILE_LIMITS.audioChars), ...note }
  } catch (e) {
    return { index: file.index, error: e instanceof Unavailable ? e.message : 'the file could not be read' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The previews of a message's files, one at a time, within the message's time; then its voice memos, which take their own. */
export async function convert(config: ConvertConfig, files: FileIn[], now = Date.now(), gone?: AbortSignal): Promise<Preview[]> {
  const deadline = now + FILE_LIMITS.messageMs
  const checked = checkedFiles(files)
  const memo = (f: FileIn) => fileKind(f.type, f.name, 0) === 'audio'
  const previews: Preview[] = []
  for (const file of checked.filter(f => !memo(f))) {
    previews.push(Date.now() >= deadline ? { index: file.index, error: "the time for this message's files ran out" } : await convertFile(config, file, Date.now(), deadline, gone))
  }
  for (const file of checked.filter(memo)) previews.push(await convertFile(config, file, Date.now(), Infinity, gone))
  return previews.sort((a, b) => a.index - b.index)
}

/**
 * The answer to POST /convert: the previews as JSON, with a space every so often until they are
 * there (JSON may start with spaces). A long memo takes minutes, and a connection with nothing on
 * it is closed; the spaces also tell the manager that the converter is still at it.
 */
export function answer(work: (gone: AbortSignal) => Promise<Preview[]>, everyMs = ALIVE_MS): Response {
  const left = new AbortController()
  let beat: Timer | undefined
  const body = new ReadableStream<Uint8Array>({
    async start(out) {
      const say = (text: string) => {
        if (!left.signal.aborted) out.enqueue(new TextEncoder().encode(text))
      }
      beat = setInterval(() => say(' '), everyMs)
      say(' ')
      void work(left.signal)
        .then(previews => JSON.stringify(previews), e => JSON.stringify({ error: String(e) }))
        .then(said => {
          clearInterval(beat)
          say(said)
          if (!left.signal.aborted) out.close()
        })
    },
    cancel() {
      clearInterval(beat)
      left.abort()
    },
  })
  return new Response(body, { headers: { 'content-type': 'application/json' } })
}

if (import.meta.main) {
  const path = process.env.WSTACK_CONVERT_CONFIG
  if (!path) {
    console.error('WSTACK_CONVERT_CONFIG is not set')
    process.exit(1)
  }
  const config = JSON.parse(readFileSync(path, 'utf8')) as ConvertConfig
  if (config.socket) {
    try {
      unlinkSync(config.socket)
    } catch {}
  }
  const handler = async (request: Request) => {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === '/convert') {
      const { files } = ((await request.json().catch(() => null)) ?? {}) as { files?: FileIn[] }
      if (!Array.isArray(files)) return Response.json({ error: 'no files' }, { status: 400 })
      return answer(gone => convert(config, files, Date.now(), gone))
    }
    return new Response('wstack converter', { status: url.pathname === '/' ? 200 : 404 })
  }
  // ten files of 25 MB, base64
  const maxRequestBodySize = 400 * 1024 * 1024
  if (config.socket) {
    Bun.serve({ unix: config.socket, maxRequestBodySize, fetch: handler })
    // the manager runs as another user in the same group
    chmodSync(config.socket, 0o660)
  } else {
    Bun.serve({ port: config.port ?? 8767, hostname: config.host ?? '127.0.0.1', maxRequestBodySize, fetch: handler })
  }
  console.error(`wstack converter: listening on ${config.socket ?? `${config.host ?? '127.0.0.1'}:${config.port ?? 8767}`}${config.whisperModel ? ', transcribing voice memos' : ''}`)
}
