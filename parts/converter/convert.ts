#!/usr/bin/env bun
/**
 * The converter: a message's files in, previews out (attachments.ts says what is shown of them).
 *
 * - documents: text by MarkItDown (installed with its pdf, docx, pptx, xlsx and outlook readers
 *   only; nothing that calls out, such as its online speech-to-text)
 * - PDFs: the same, and the first page as an image
 * - voice memos: a transcript by whisper.cpp with a local model, of the first ten minutes, made in
 *   two-minute pieces, so a memo that runs out of time still has what was heard by then
 * - images: a copy no larger than the model takes
 *
 * It holds no login and needs no network: deployed, it has none, and the manager reaches it over a
 * unix socket. It keeps nothing: each file is written to a directory of its own, which is removed
 * once the file is done. Every file is checked here for kind and size again, and given 20 seconds
 * (a voice memo 45), and all of a message's files 90.
 *
 *   WSTACK_CONVERT_CONFIG=/path/convert.json bun src/convert.ts
 */

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { availableParallelism, tmpdir } from 'os'
import { join } from 'path'
import { checkedFiles, extensionOf, FILE_LIMITS, fileKind, type FileIn, type Preview } from '@wstack/common/attachments.ts'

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

async function run(argv: string[], until: number): Promise<{ code: number; out: string; err: string }> {
  const ms = until - Date.now()
  if (ms <= 0) return { code: -1, out: '', err: 'timed out' }
  const proc = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', cwd: tmpdir() })
  let timer: Timer | undefined
  const late = new Promise<null>(resolve => {
    timer = setTimeout(() => {
      proc.kill(9)
      resolve(null)
    }, ms)
  })
  // at the deadline it is given up on, even if something it started still holds its output open
  const done = await Promise.race([Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]), late])
  clearTimeout(timer)
  if (!done) return { code: -1, out: '', err: 'timed out' }
  const [out, err, code] = done
  return { code, out, err }
}

class Unavailable extends Error {}

const failed = (what: string, r: { code: number; err: string }) => new Unavailable(r.err === 'timed out' ? 'it took too long' : `${what} failed`)

function cut(text: string): { text: string; chars: number } {
  const clean = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
  return { text: clean.slice(0, FILE_LIMITS.previewChars), chars: clean.length }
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

/** What whisper hears in a voice memo, piece by piece, until the time is up. */
async function transcribe(config: ConvertConfig, input: string, dir: string, until: number): Promise<{ text: string; heard: number; of: number }> {
  const pieceSeconds = 120
  const split = await run(
    [config.ffmpeg ?? 'ffmpeg', '-nostdin', '-loglevel', 'error', '-t', String(FILE_LIMITS.audioSeconds), '-i', input, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'segment', '-segment_time', String(pieceSeconds), join(dir, 'piece%03d.wav')],
    until,
  )
  if (split.code !== 0) throw failed('reading the audio', split)
  const pieces = readdirSync(dir).filter(f => /^piece\d+\.wav$/.test(f)).sort()
  const said: string[] = []
  for (const piece of pieces) {
    // a piece takes a few seconds; one that cannot finish is not started
    if (until - Date.now() < 3000) break
    const heard = await run([config.whisper ?? 'whisper-cli', '-m', config.whisperModel!, '-f', join(dir, piece), '-nt', '-np', '-t', String(Math.min(8, availableParallelism()))], until)
    if (heard.code !== 0) {
      if (said.length === 0) throw failed('speech-to-text', heard)
      break
    }
    said.push(heard.out.replace(/\s+/g, ' ').trim())
  }
  return { text: said.join(' ').trim(), heard: said.length * pieceSeconds, of: pieces.length * pieceSeconds }
}

/** The preview of one file, done by `deadline` at the latest. */
export async function convertFile(config: ConvertConfig, file: FileIn, now = Date.now(), deadline = Infinity): Promise<Preview> {
  const bytes = Buffer.from(file.data, 'base64')
  const kind = fileKind(file.type, file.name, bytes.length)
  if (!kind) return { index: file.index, error: 'not a kind that is read' }
  const until = Math.min(deadline, now + (kind === 'audio' ? FILE_LIMITS.audioMs : FILE_LIMITS.perFileMs))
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
    const heard = await transcribe(config, input, dir, until)
    if (!heard.text) return { index: file.index, ...length, error: heard.heard === 0 && heard.of > 0 ? 'it took too long' : 'no speech was heard' }
    // what was left when the time ran out
    const total = 'seconds' in length ? Math.min(length.seconds!, FILE_LIMITS.audioSeconds) : heard.of
    const note = heard.heard < heard.of ? { note: `transcribed the first ${clock(heard.heard)} of ${clock(total)}; the time ran out` } : {}
    return { index: file.index, ...length, ...cut(heard.text), ...note }
  } catch (e) {
    return { index: file.index, error: e instanceof Unavailable ? e.message : 'the file could not be read' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The previews of a message's files, one at a time, in their order, within the message's time. */
export async function convert(config: ConvertConfig, files: FileIn[], now = Date.now()): Promise<Preview[]> {
  const deadline = now + FILE_LIMITS.messageMs
  const previews: Preview[] = []
  for (const file of checkedFiles(files)) {
    previews.push(Date.now() >= deadline ? { index: file.index, error: "the time for this message's files ran out" } : await convertFile(config, file, Date.now(), deadline))
  }
  return previews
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
      try {
        return Response.json(await convert(config, ((await request.json()) as { files: FileIn[] }).files))
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 400 })
      }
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
