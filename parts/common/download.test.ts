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

const serve = (body: BodyInit | null, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch

describe('downloading an attachment', () => {
  test('saved under its name, with no .part left', async () => {
    const path = join(scratch(), 'a.txt')
    await saveTo('https://cdn.test/a', path, 5, serve('hello'))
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
    await saveTo('https://cdn.test/big', path, 64 * piece.length, serve(body))
    expect(statSync(path).size).toBe(64 * piece.length)
  })

  test('an HTTP error leaves nothing behind', async () => {
    const path = join(scratch(), 'gone.png')
    await expect(saveTo('https://cdn.test/gone', path, 3, serve('nope', 404))).rejects.toThrow('HTTP 404')
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.part`)).toBe(false)
  })

  test('a cut-off download is an error, not a short file', async () => {
    const path = join(scratch(), 'cut.mov')
    await expect(saveTo('https://cdn.test/cut', path, 100, serve('only part of it'))).rejects.toThrow('got 15 of 100 bytes')
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.part`)).toBe(false)
  })

  test('more bytes than listed is still a whole file', async () => {
    const path = join(scratch(), 'shot.png')
    await saveTo('https://cdn.test/shot', path, 3, serve('re-encoded'))
    expect(readFileSync(path, 'utf8')).toBe('re-encoded')
    expect(existsSync(`${path}.part`)).toBe(false)
  })
})
