import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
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
  const state = { status: 200 }
  const server = Bun.serve({
    port: 0,
    fetch: async r => {
      if (r.headers.get('authorization') !== 'Bearer tok') return new Response('', { status: 401 })
      if (state.status === 200) got.push((await r.json()) as Piece)
      return new Response('{}', { status: state.status })
    },
  })
  servers.push(server)
  const said: string[] = []
  const shipper = () => new LogShipper({ url: `http://localhost:${server.port}`, token: 'tok', folders: [{ harness: 'claude', dir }, { harness: 'codex', dir: join(home, 'nothing-here') }], stateFile: join(home, 'sent.json'), log: l => said.push(l), ...options })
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

test('logs and telemetry only when the chart says where to, and never over the agent’s own', () => {
  expect(logsConfig({})).toBeNull()
  expect(claudeTelemetryEnv({})).toEqual({})
  const env = { WSTACK_LOGS_URL: 'http://logs:8770/', WSTACK_LOGS_TOKEN: 'tok' }
  expect(claudeTelemetryEnv(env)).toMatchObject({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://logs:8770/v1/logs', OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=Bearer tok' })
  expect(claudeTelemetryEnv({ ...env, OTEL_LOGS_EXPORTER: 'console' })).toEqual({})
})
