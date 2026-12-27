import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { claudeTelemetryEnv, LogShipper, logsConfig, type ShipperOptions } from './ship-logs.ts'

type Piece = { harness: string; file: string; offset: number; text: string }
const servers: { stop(force?: boolean): unknown }[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

/** A home with a transcript folder, and a collector that remembers what it is sent. */
function office(options: Partial<ShipperOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ship-'))
  const dir = join(home, 'projects')
  mkdirSync(join(dir, 'desk'), { recursive: true })
  const got: Piece[] = []
  const state = { status: 200, wait: 0 }
  const server = Bun.serve({
    port: 0,
    fetch: async r => {
      await Bun.sleep(state.wait)
      if (r.headers.get('authorization') !== 'Bearer tok') return new Response('', { status: 401 })
      if (state.status === 200) got.push((await r.json()) as Piece)
      return new Response('{}', { status: state.status })
    },
  })
  servers.push(server)
  const said: string[] = []
  const shipper = (more: Partial<ShipperOptions> = {}) => new LogShipper({ url: `http://localhost:${server.port}`, token: 'tok', folders: [{ harness: 'claude', dir }, { harness: 'codex', dir: join(home, 'nothing-here') }], stateFile: join(home, 'sent.json'), log: l => said.push(l), ...options, ...more })
  return { dir, got, state, said, shipper, file: join(dir, 'desk', 'a.jsonl'), stateFile: join(home, 'sent.json') }
}

describe('the transcripts, sent to the collector', () => {
  test('whole lines only, each once, from where the last run got to', async () => {
    const o = office()
    writeFileSync(o.file, '{"n":1}\n{"n":"é"}\n{"half')
    writeFileSync(join(o.dir, 'desk', 'notes.md'), 'not a transcript\n')
    await o.shipper().once()
    expect(o.got).toMatchObject([{ harness: 'claude', file: 'desk/a.jsonl', offset: 0, text: '{"n":1}\n{"n":"é"}' }])
    // the line is finished, after a restart
    appendFileSync(o.file, ' a line"}\n')
    const s = o.shipper()
    await s.once()
    await s.once()
    expect(o.got).toHaveLength(2)
    expect(o.got[1]).toMatchObject({ offset: Buffer.byteLength('{"n":1}\n{"n":"é"}\n'), text: '{"half a line"}' })
  })

  test('nothing is lost while the collector is down, and it is said once', async () => {
    const o = office()
    writeFileSync(o.file, '{"n":1}\n')
    o.state.status = 503
    const s = o.shipper()
    await s.once()
    await s.once()
    expect(o.got).toEqual([])
    expect(o.said).toHaveLength(1)
    o.state.status = 200
    await s.once()
    expect(o.got).toHaveLength(1)
    expect(o.said).toEqual([expect.stringContaining('not sent'), 'logs: the collector takes them again'])
  })

  test('a big file goes in pieces, and a line longer than a piece goes whole', async () => {
    const o = office({ pieceBytes: 50 })
    const lines = [...Array(20)].map((_, i) => JSON.stringify({ i, pad: 'x'.repeat(i === 7 ? 500 : 10) }))
    writeFileSync(o.file, `${lines.join('\n')}\n`)
    await o.shipper().once()
    expect(o.got.length).toBeGreaterThan(5)
    expect(o.got.map(p => p.text).join('\n')).toBe(lines.join('\n'))
  })

  test('a line past the most it holds goes in parts, and the rest still goes', async () => {
    const o = office({ pieceBytes: 10, maxLine: 40 })
    writeFileSync(o.file, `${'x'.repeat(100)}\n{"n":2}\n`)
    await o.shipper().once()
    expect(o.got.map(p => p.text).join('')).toBe(`${'x'.repeat(100)}\n{"n":2}`)
    expect(o.got.at(-1)!.text).toEndWith('\n{"n":2}')
  })

  test('a file written over is sent again; one that is gone is forgotten', async () => {
    const o = office()
    writeFileSync(o.file, '{"n":1}\n{"n":2}\n')
    const s = o.shipper()
    await s.once()
    writeFileSync(o.file, '{"n":3}\n')
    await s.once()
    expect(o.got.map(p => [p.offset, p.text])).toEqual([[0, '{"n":1}\n{"n":2}'], [0, '{"n":3}']])
    rmSync(o.file)
    await s.once()
    expect(JSON.parse(readFileSync(o.stateFile, 'utf8'))).toEqual({})
  })

  test('a last look on the way out, and never longer than it is given', async () => {
    const o = office()
    const s = o.shipper()
    s.start()
    await Bun.sleep(20)
    writeFileSync(o.file, '{"n":1}\n')
    await s.stop()
    expect(o.got).toHaveLength(1)
  })
})

describe('old transcripts, once a handoff made them so', () => {
  test('what the collector has is deleted, after sending what is new; nothing else is', async () => {
    const o = office()
    const memory = join(o.dir, 'desk', 'memory')
    mkdirSync(memory)
    writeFileSync(join(memory, 'MEMORY.md'), 'keep me')
    writeFileSync(o.file, '{"n":1}\n')
    const s = o.shipper()
    await s.once()
    // since the last look, and a line it was killed in
    appendFileSync(o.file, '{"n":2}\n{"ha')
    await s.clear()
    expect(o.got.map(p => p.text)).toEqual(['{"n":1}', '{"n":2}', '{"ha'])
    expect(existsSync(o.file)).toBe(false)
    expect(readFileSync(join(memory, 'MEMORY.md'), 'utf8')).toBe('keep me')
    expect(JSON.parse(readFileSync(o.stateFile, 'utf8'))).toEqual({})
    expect(o.said).toEqual(['logs: deleted 1 old transcripts (0 MB)'])
    // the next session's file is a new one
    writeFileSync(o.file, '{"n":3}\n')
    await s.once()
    expect(o.got.at(-1)).toMatchObject({ offset: 0, text: '{"n":3}' })
  })

  test('what it doesn’t have stays, while it is down or slow', async () => {
    const o = office()
    const sent = join(o.dir, 'desk', 'sent.jsonl')
    writeFileSync(sent, '{"n":1}\n')
    const s = o.shipper()
    await s.once()
    writeFileSync(o.file, '{"n":2}\n')
    o.state.status = 503
    await s.clear()
    expect([existsSync(sent), existsSync(o.file)]).toEqual([false, true])
    expect(o.said.at(-1)).toContain('1 stay')
    o.state.status = 200
    o.state.wait = 400
    const start = Date.now()
    await s.clear(50)
    expect(Date.now() - start).toBeLessThan(300)
    expect(existsSync(o.file)).toBe(true)
    await s.once()
    await s.clear()
    expect(existsSync(o.file)).toBe(false)
  })

  test('a folder to keep is only read', async () => {
    const o = office()
    // a blind run may still be writing it
    writeFileSync(o.file, '{"n":1}\n{"ha')
    const s = o.shipper({ folders: [{ harness: 'claude', dir: o.dir, keep: true }] })
    await s.clear()
    expect(o.got.map(p => p.text)).toEqual(['{"n":1}'])
    expect(existsSync(o.file)).toBe(true)
  })
})

test('logs and telemetry only when the chart says where to, and never over the agent’s own', () => {
  expect(logsConfig({})).toBeNull()
  expect(claudeTelemetryEnv({})).toEqual({})
  const env = { WSTACK_LOGS_URL: 'http://logs:8770/', WSTACK_LOGS_TOKEN: 'tok' }
  expect(claudeTelemetryEnv(env)).toMatchObject({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://logs:8770/v1/logs', OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=Bearer tok' })
  expect(claudeTelemetryEnv({ ...env, OTEL_LOGS_EXPORTER: 'console' })).toEqual({})
})
