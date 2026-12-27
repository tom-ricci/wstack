#!/usr/bin/env bun
/**
 * The log collector: takes in what the agents' sessions write down and keeps it in the store
 * (ClickHouse), for questions like which model is fastest, what fails and why, and which programs
 * agents reach for and don't have.
 *
 *   POST /lines     pieces of transcripts, from each agent's desk (parts/desk/ship-logs.ts)
 *   POST /v1/logs   the harness's own telemetry (OpenTelemetry, OTLP over HTTP as JSON)
 *   POST /office    what the office itself did, from the manager (parts/post-office/office-log.ts)
 *   GET  /          200 once the store is ready
 *
 * Each agent has a token of its own, and that token alone says whose lines they are: an agent can't
 * write as another. The office's token is the manager's, and only it can say what the office did.
 * Nothing is read back here; the store has a user that can only read, for the agents the chart names
 * (logs.readers). A piece is answered only once it is in the store, and its sender sends it again
 * until then. The same lines twice make the same rows (rows.ts).
 *
 *   WSTACK_LOGS_STORE=http://logs-store:8123 WSTACK_LOGS_STORE_PASSWORD=... WSTACK_LOGS_TOKENS=/secrets/agents
 */

import { timingSafeEqual } from 'crypto'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { STORED_BASE64 } from './clean.ts'
import { Clickhouse } from './clickhouse.ts'
import { addLine, DERIVED, emptyRows, type Rows, telemetryRows } from './rows.ts'
import { officeRows } from './office-rows.ts'
import { SCHEMA } from './schema.ts'

/** Raise it when clean.ts takes out more: the collector then takes it out of the lines already kept (scrub). */
const CLEANED = 1

/** How much of a transcript scrub goes through in one statement. */
const SCRUB_BYTES = 1_000_000_000

const quote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`

/** A piece of a transcript: whole lines, from `offset` bytes into the file. */
export type Piece = { harness: string; file: string; offset: number; at: number; text: string }

/** The rows of a piece, each line with its own place in the file. */
export function pieceRows(agent: string, piece: Piece, rows: Rows = emptyRows()): Rows {
  let offset = piece.offset
  for (const line of piece.text.split('\n')) {
    if (line.trim()) addLine(rows, { agent, harness: piece.harness, file: piece.file, at: piece.at, offset }, line)
    offset += Buffer.byteLength(line) + 1
  }
  return rows
}

const isPiece = (p: unknown): p is Piece => {
  const x = p as Piece
  return typeof x === 'object' && x !== null && typeof x.harness === 'string' && typeof x.file === 'string' && typeof x.text === 'string' && Number.isSafeInteger(x.offset) && x.offset >= 0 && Number.isFinite(x.at)
}

export class Collector {
  ready = false

  constructor(
    private readonly store: Clickhouse,
    /** Each agent's token. */
    private readonly tokens: Map<string, string>,
    private readonly log: (line: string) => void,
    /** The manager's token, for what the office itself did. */
    private readonly officeToken = '',
  ) {}

  /** Makes the tables, waiting for the store to be up. */
  async start(retryMs = 3000): Promise<void> {
    for (let tries = 0; ; tries++) {
      try {
        for (const statement of SCHEMA) await this.store.run(statement)
        break
      } catch (e) {
        if (tries % 20 === 0) this.log(`the store isn't ready: ${e}`)
        await Bun.sleep(retryMs)
      }
    }
    this.ready = true
    this.log('ready')
  }

  /** Whether a request carries this token. */
  private has(request: Request, token: string): boolean {
    const given = Buffer.from(/^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '')
    const wanted = Buffer.from(token)
    return wanted.length > 0 && wanted.length === given.length && timingSafeEqual(wanted, given)
  }

  /** The agent a request's token belongs to. */
  private agentOf(request: Request): string | null {
    let agent: string | null = null
    for (const [id, token] of this.tokens) if (this.has(request, token)) agent = id
    return agent
  }

  /** Puts rows in the store. If any of it fails, the piece is sent again, and the same rows with it. */
  private async keep(rows: Partial<Rows> & { messages?: object[] }): Promise<void> {
    await Promise.all(Object.entries(rows).map(([table, list]) => this.store.insert(`wstack.${table}`, list ?? [])))
  }

  fetch = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    if (request.method === 'GET' && path === '/') return new Response(this.ready ? 'wstack logs' : 'waiting for the store', { status: this.ready ? 200 : 503 })
    if (request.method !== 'POST' || !['/lines', '/v1/logs', '/office'].includes(path)) return new Response('not found', { status: 404 })
    const agent = path !== '/office' ? this.agentOf(request) : this.has(request, this.officeToken) ? 'the office' : null
    if (!agent) return Response.json({ error: 'no such token' }, { status: 401 })
    if (!this.ready) return Response.json({ error: 'the store is not ready' }, { status: 503 })
    const body: unknown = await request.json().catch(() => null)
    if (path === '/lines' && !isPiece(body)) return Response.json({ error: 'not a piece of a transcript' }, { status: 400 })
    const office = path === '/office' ? officeRows(body) : null
    if (path === '/office' && !office) return Response.json({ error: 'not what the office did' }, { status: 400 })
    try {
      await this.keep(office ?? (path === '/lines' ? pieceRows(agent, body as Piece) : { events: telemetryRows(agent, body) }))
      return Response.json({})
    } catch (e) {
      this.log(`${agent}: not kept: ${e}`)
      return Response.json({ error: 'the store did not take it' }, { status: 503 })
    }
  }

  /**
   * Takes files as base64 out of the lines kept before clean.ts knew them (Codex's data: URLs, most
   * of what it wrote). A line's hash is in its key, so it can't be changed in place: each file's
   * lines go in again without them, and the old ones are deleted at the end. Stopped halfway, it
   * starts over, and the same lines twice are there once.
   */
  async scrub(): Promise<void> {
    const [had] = await this.store.rows<{ value: string }>(`SELECT value FROM wstack.meta FINAL WHERE key = 'cleaned'`)
    if (Number(had?.value ?? 0) >= CLEANED) return
    const has = `length(line) >= 1000 AND match(line, ${quote(STORED_BASE64)})`
    const columns = 'agent, harness, file, offset, ts, type, session'
    const files = await this.store.rows<{ agent: string; file: string; last: number }>('SELECT agent, file, max(offset) AS last FROM wstack.raw GROUP BY agent, file')
    if (files.length) this.log(`taking files out of the lines of ${files.length} transcripts`)
    for (const { agent, file, last } of files) {
      // a piece of the file at a time, as a statement has two minutes (clickhouse.ts)
      for (let from = 0; from <= last; from += SCRUB_BYTES) {
        const piece = `agent = ${quote(agent)} AND file = ${quote(file)} AND offset >= ${from} AND offset < ${from + SCRUB_BYTES}`
        await this.store.run(
          `INSERT INTO wstack.raw (${columns}, line) SELECT ${columns}, replaceRegexpAll(line, ${quote(STORED_BASE64)}, '[bytes left out]') FROM wstack.raw WHERE ${piece} AND ${has}`,
          // in small blocks: a line can be 64 MB
          { max_threads: '1', max_block_size: '16', min_insert_block_size_rows: '1000', min_insert_block_size_bytes: '67108864' },
        )
      }
    }
    // the store does it in the background, and goes on with it after a restart
    if (files.length) await this.store.run(`ALTER TABLE wstack.raw DELETE WHERE ${has}`)
    await this.store.insert('wstack.meta', [{ key: 'cleaned', value: String(CLEANED) }])
    this.log('no files are left in the lines')
  }

  /** Makes the rows again from the raw lines, when what is made of them has changed since (rows.ts, DERIVED). */
  async rebuild(): Promise<void> {
    const [had] = await this.store.rows<{ value: string }>(`SELECT value FROM wstack.meta FINAL WHERE key = 'derived'`)
    if (Number(had?.value ?? 0) >= DERIVED) return
    const files = await this.store.rows<{ agent: string; file: string }>('SELECT DISTINCT agent, file FROM wstack.raw')
    if (files.length) this.log(`making the rows again from ${files.length} files`)
    await Promise.all(
      [1, 2, 3, 4].map(async () => {
        for (let next = files.pop(); next; next = files.pop()) await this.remake(next.agent, next.file)
      }),
    )
    await this.store.insert('wstack.meta', [{ key: 'derived', value: String(DERIVED) }])
    this.log('the rows are made of the latest')
  }

  /** Makes one file's rows again from its raw lines. */
  async remake(agent: string, file: string): Promise<void> {
    const page = 2000
    for (let from = 0; ; ) {
      const lines = await this.store.rows<{ harness: string; offset: number; at: number; line: string }>(
        `SELECT harness, offset, toUnixTimestamp64Milli(ts) AS at, line FROM wstack.raw WHERE agent = ${quote(agent)} AND file = ${quote(file)} AND offset >= ${from} ORDER BY offset LIMIT ${page}`,
      )
      const rows = emptyRows()
      for (const l of lines) addLine(rows, { agent, file, harness: l.harness, offset: l.offset, at: l.at }, l.line)
      await this.keep({ ...rows, raw: [] })
      if (lines.length < page) return
      // the last offset again, in case another version of the line is at it; but always forward
      from = Math.max(from + 1, lines.at(-1)!.offset)
    }
  }
}

if (import.meta.main) {
  const log = (line: string) => console.error(`wstack logs: ${line}`)
  const { WSTACK_LOGS_STORE: url, WSTACK_LOGS_STORE_PASSWORD: password, WSTACK_LOGS_TOKENS: dir, WSTACK_LOGS_OFFICE_TOKEN: office } = process.env
  if (!url || !password || !dir) {
    log('needs WSTACK_LOGS_STORE, WSTACK_LOGS_STORE_PASSWORD and WSTACK_LOGS_TOKENS')
    process.exit(1)
  }
  const tokens = new Map(readdirSync(dir).filter(f => !f.startsWith('.')).map(id => [id, readFileSync(join(dir, id), 'utf8').trim()] as const))
  const collector = new Collector(new Clickhouse({ url, user: 'collector', password }), tokens, log, office)
  const port = Number(process.env.WSTACK_LOGS_PORT || 8770)
  Bun.serve({ port, hostname: '0.0.0.0', maxRequestBodySize: 256 * 1024 * 1024, idleTimeout: 255, fetch: collector.fetch })
  log(`listening on ${port} for ${tokens.size} agents`)
  await collector.start()
  await collector.rebuild().catch(e => log(`could not make the rows again: ${e}`))
  await collector.scrub().catch(e => log(`could not take the files out of the lines: ${e}`))
}
