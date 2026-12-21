import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { saveTo } from './download.ts'

const dirs: string[] = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wstack-download-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const serve = (body: BodyInit | null, status = 200, headers: Record<string, string> = {}) =>
  (async () => new Response(body, { status, headers })) as unknown as typeof fetch

describe('downloading an attachment', () => {
  test('saved under its name, with no .part left', async () => {
    const path = join(scratch(), 'a.txt')
    await saveTo('https://cdn.test/a', path, serve('hello'))
    expect(readFileSync(path, 'utf8')).toBe('hello')
    expect(existsSync(`${path}.part`)).toBe(false)
  })

  test('a big file is streamed in pieces, not held whole', async () => {
    const piece = new Uint8Array(1024 * 1024).fill(7)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 64) controller.enqueue(piece)
        else controller.close()
      },
    })
    const path = join(scratch(), 'big.mp4')
    await saveTo('https://cdn.test/big', path, serve(body))
    expect(statSync(path).size).toBe(64 * piece.length)
  })

  test('an HTTP error leaves nothing behind', async () => {
    const path = join(scratch(), 'gone.png')
    await expect(saveTo('https://cdn.test/gone', path, serve('nope', 404))).rejects.toThrow('HTTP 404')
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.part`)).toBe(false)
  })

  test('an image Discord re-encoded is kept, whether it came out bigger or smaller than listed', async () => {
    // the message listed 311912 bytes; Discord served 303325 (and another time, more than listed)
    for (const body of ['twelve bytes', 'four']) {
      const path = join(scratch(), `shot-${body.length}.png`)
      await saveTo('https://cdn.test/shot', path, serve(body, 200, { 'content-length': String(body.length) }))
      expect(readFileSync(path, 'utf8')).toBe(body)
    }
  })

  test('a cut-off download (shorter than the server said it sent) is an error, not a short file', async () => {
    const path = join(scratch(), 'cut.mov')
    await expect(saveTo('https://cdn.test/cut', path, serve('only part of it', 200, { 'content-length': '100' }))).rejects.toThrow(
      'got 15 of 100 bytes',
    )
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.part`)).toBe(false)
  })

  test('a compressed body is not held to its length header', async () => {
    const path = join(scratch(), 'z.txt')
    await saveTo('https://cdn.test/z', path, serve('unpacked text', 200, { 'content-length': '5', 'content-encoding': 'gzip' }))
    expect(readFileSync(path, 'utf8')).toBe('unpacked text')
  })
})
