import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Clickhouse } from './clickhouse.ts'
import { Collector } from './logs.ts'
import { answers, QUESTIONS } from './report.ts'
import { DERIVED } from './rows.ts'

const quiet = () => {}
const piece = (lines: object[], offset = 0) => ({ harness: 'claude', file: 'p/s.jsonl', offset, at: Date.now(), text: lines.map(l => JSON.stringify(l)).join('\n') })
const post = (path: string, token: string, body: unknown) => new Request(`http://logs${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })

describe('the collector, with a store that only remembers', () => {
  const kept: { table: string; rows: { agent?: string }[] }[] = []
  let broken = false
  const store = {
    run: async () => '',
    rows: async () => [],
    insert: async (table: string, rows: { agent?: string }[]) => {
      if (broken) throw new Error('full')
      kept.push({ table, rows })
    },
  } as unknown as Clickhouse
  const collector = new Collector(store, new Map([['ada', 'token-a'], ['bo', 'token-b']]), quiet, 'token-office')

  test('takes nothing before the store is ready', async () => {
    expect((await collector.fetch(new Request('http://logs/'))).status).toBe(503)
    expect((await collector.fetch(post('/lines', 'token-a', piece([{ type: 'mode' }])))).status).toBe(503)
    await collector.start()
    expect((await collector.fetch(new Request('http://logs/'))).status).toBe(200)
  })

  test('the token alone says whose lines they are', async () => {
    const forged = { ...piece([{ type: 'mode' }]), agent: 'ada' }
    expect((await collector.fetch(post('/lines', 'token-b', forged))).status).toBe(200)
    expect(kept.find(k => k.table === 'wstack.raw')!.rows.map(r => r.agent)).toEqual(['bo'])
    for (const token of ['', 'token-c', 'token-']) expect((await collector.fetch(post('/lines', token, forged))).status).toBe(401)
  })

  test('refuses what is not a piece, and says when it could not keep one', async () => {
    expect((await collector.fetch(post('/lines', 'token-a', { text: 'x' }))).status).toBe(400)
    broken = true
    expect((await collector.fetch(post('/lines', 'token-a', piece([{ type: 'mode' }])))).status).toBe(503)
    broken = false
  })

  test('only the office’s token says what the office did, and it says nothing else', async () => {
    const did = { events: [{ name: 'decision', agent: '', id: 'm1', at: Date.now(), attrs: { woke: 'ada' } }] }
    for (const token of ['', 'token-a']) expect((await collector.fetch(post('/office', token, did))).status).toBe(401)
    expect((await collector.fetch(post('/lines', 'token-office', piece([{ type: 'mode' }])))).status).toBe(401)
    expect((await collector.fetch(post('/office', 'token-office', { text: 'x' }))).status).toBe(400)
    expect((await collector.fetch(post('/office', 'token-office', did))).status).toBe(200)
    expect(kept.findLast(k => k.table === 'wstack.events')!.rows).toMatchObject([{ agent: '', source: 'office', name: 'decision', id: 'm1', attrs: { woke: 'ada' } }])
    // without a token set, nobody has it
    const without = new Collector(store, new Map(), quiet)
    await without.start()
    expect((await without.fetch(post('/office', '', did))).status).toBe(401)
  })

  test('remembers which rows it has made', async () => {
    await collector.rebuild()
    expect(kept.at(-1)).toEqual({ table: 'wstack.meta', rows: [{ key: 'derived', value: String(DERIVED) }] as never })
    await collector.scrub()
    expect(kept.at(-1)).toEqual({ table: 'wstack.meta', rows: [{ key: 'cleaned', value: '1' }] as never })
  })
})

// the tables and views, in a real ClickHouse: WSTACK_TEST_STORE=http://localhost:8123 (CI runs one),
// as WSTACK_TEST_STORE_USER with WSTACK_TEST_STORE_PASSWORD. It uses the database wstack
const url = process.env.WSTACK_TEST_STORE
describe.skipIf(!url)('the store', () => {
  const store = new Clickhouse({ url: url ?? '', user: process.env.WSTACK_TEST_STORE_USER ?? 'default', password: process.env.WSTACK_TEST_STORE_PASSWORD ?? '' })
  // an agent of its own, so a store with something in it is no trouble
  const agent = `test-${Date.now()}`
  const collector = new Collector(store, new Map([[agent, 'token']]), quiet, 'office')
  const time = (s: number) => new Date(Date.parse('2026-12-22T03:00:00Z') + s * 1000).toISOString()
  const base = { sessionId: 's1' }
  const usage = (output_tokens: number) => ({ input_tokens: 5, output_tokens, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 })
  const lines = [
    { ...base, type: 'user', uuid: 'u1', promptId: 'p1', timestamp: time(0), message: { role: 'user', content: '<channel source="discord" sender="Sam" sender_role="admin">\nhi\n</channel>' } },
    { ...base, type: 'assistant', uuid: 'a1', requestId: 'r1', timestamp: time(1), message: { id: 'm1', model: 'x', usage: usage(50), content: [{ type: 'text', text: 'Looking.' }] } },
    { ...base, type: 'assistant', uuid: 'a2', requestId: 'r1', timestamp: time(2), message: { id: 'm1', model: 'x', usage: usage(50), content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'helm version; nix shell nixpkgs#helm' } }] } },
    { type: 'call-started', sessionId: 's1', toolUseId: 't1', timestamp: time(3) },
    { ...base, type: 'user', uuid: 'u2', promptId: 'p1', timestamp: time(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Exit code 127\nbash: helm: command not found' }] } },
    { ...base, type: 'assistant', uuid: 'a3', requestId: 'r2', timestamp: time(6), message: { id: 'm2', model: 'x', usage: usage(7), content: [{ type: 'text', text: 'No helm.' }] } },
  ]
  const attributes = Object.entries({ request_id: 'r1', duration_ms: '1500', ttft_ms: '500', cost_usd: '0.25' }).map(([key, stringValue]) => ({ key, value: { stringValue } }))
  const telemetry = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: '1797908725257000000', body: { stringValue: 'claude_code.api_request' }, attributes }] }] }] }
  const ask = <T>(sql: string) => store.rows<T>(sql.replaceAll('$agent', `'${agent}'`))

  beforeAll(async () => {
    await collector.start(500)
    // twice: what is sent again changes nothing
    for (let i = 0; i < 2; i++) {
      expect((await collector.fetch(post('/lines', 'token', piece(lines)))).status).toBe(200)
      expect((await collector.fetch(post('/v1/logs', 'token', telemetry))).status).toBe(200)
    }
  }, 60_000)

  afterAll(async () => {
    for (const table of ['raw', 'blocks', 'tool_calls', 'tool_starts', 'tool_results', 'prompts', 'events', 'messages']) await store.run(`DELETE FROM wstack.${table} WHERE agent = '${agent}'`)
  })

  test('a line sent twice is there once', async () => {
    expect(await ask('SELECT count() AS n FROM wstack.raw FINAL WHERE agent = $agent')).toEqual([{ n: lines.length }])
  })

  test('a response counts its tokens once, with its speed and cost from the telemetry', async () => {
    expect(await ask('SELECT message_id, output_tokens, tool_calls, cost_usd, tokens_per_second FROM wstack.responses WHERE agent = $agent ORDER BY message_id')).toEqual([
      { message_id: 'm1', output_tokens: 50, tool_calls: 1, cost_usd: 0.25, tokens_per_second: 50 },
      { message_id: 'm2', output_tokens: 7, tool_calls: 0, cost_usd: null, tokens_per_second: null },
    ])
  })

  test('a tool call has its result, and its time from when it started', async () => {
    expect(await ask('SELECT name, finished, failed, exit_code, duration_ms FROM wstack.tools WHERE agent = $agent')).toEqual([{ name: 'Bash', finished: 1, failed: 1, exit_code: 127, duration_ms: 2000 }])
    expect(await ask('SELECT program, asked_for FROM wstack.missing_programs WHERE agent = $agent')).toEqual([{ program: 'helm', asked_for: 1 }])
    expect(await ask('SELECT package FROM wstack.nix_packages WHERE agent = $agent')).toEqual([{ package: 'helm' }])
  })

  test('a turn has its steps, its tools and who asked', async () => {
    expect(await ask('SELECT sender, steps, tools, failed, used FROM wstack.turns WHERE agent = $agent')).toEqual([{ sender: 'Sam', steps: 2, tools: 1, failed: 1, used: ['Bash'] }])
  })

  test('a message has what became of it last, however often it changed, and how long that took', async () => {
    const at = Date.parse(time(0))
    const message = { agent, id: 'd1', chatId: 'c', chat: 'general', chatKind: 'text', senderId: '1', sender: 'Sam', senderKind: 'admin', addressed: 'you', text: 'hi', files: [], at, state: 'queued', missed: 0, nudges: 0, shown: 0, deleted: 0 }
    for (const more of [{}, { state: 'delivered', deliveredAt: at + 1500 }, { state: 'resolved', deliveredAt: at + 1500, outcome: 'replied', outcomeAt: at + 9000 }]) {
      expect((await collector.fetch(post('/office', 'office', { messages: [{ ...message, ...more }] }))).status).toBe(200)
    }
    expect(await ask('SELECT sender, outcome, waited_ms, answered_ms FROM wstack.answers WHERE agent = $agent')).toEqual([{ sender: 'Sam', outcome: 'replied', waited_ms: 1500, answered_ms: 9000 }])
  })

  test('a decision has whom it woke, and its cost', async () => {
    const attrs = { message_id: agent, by: 'model', woke: 'ada bo', named: '', reason: 'both asked', ms: '2100', model: 'sonnet', input_tokens: '900', cost_usd: '0.01' }
    expect((await collector.fetch(post('/office', 'office', { events: [{ name: 'decision', agent, id: agent, at: Date.now(), attrs }] }))).status).toBe(200)
    expect(await ask('SELECT decided, woke, named, ms, input_tokens, cost_usd FROM wstack.decisions WHERE message_id = $agent')).toEqual([{ decided: 1, woke: ['ada', 'bo'], named: [], ms: 2100, input_tokens: 900, cost_usd: 0.01 }])
  })

  test('the report has an answer to each of its questions', async () => {
    const inWstack = new URL(url!)
    inWstack.searchParams.set('database', 'wstack')
    const reader = new Clickhouse({ url: inWstack.href, user: process.env.WSTACK_TEST_STORE_USER ?? 'default', password: process.env.WSTACK_TEST_STORE_PASSWORD ?? '' })
    // everything above happened at about this time
    const { ranges } = await answers(reader, '', new Date(time(3600)))
    const week = ranges[0]!.answers
    expect(week.agents!.find(a => a.agent === agent)).toMatchObject({ responses: 2, output: 57, calls: 1, failing: 1, turns: 1 })
    expect(week.missing!.find(p => p.name === 'helm')!.agents).toContain(agent)
    expect(week.why!.find(w => w.name === 'A program was missing')!.agents).toContain(agent)
    expect(week.waits!.find(w => w.agent === agent)).toMatchObject({ messages: 1, waited: 1500, answered: 9000 })
    expect(Object.keys(week)).toEqual(Object.keys(QUESTIONS))
  }, 60_000)

  test('files kept in lines from before they were left out are taken out, once', async () => {
    const file = "p/it's old.jsonl"
    const old = (offset: number, line: string) => ({ agent, harness: 'codex', file, offset, ts: time(offset % 1e9), type: 'response_item', session: 's2', line })
    const url = `data:image/png;base64,${'QUJD'.repeat(500)}==`
    await store.insert('wstack.raw', [old(0, JSON.stringify({ image_url: url })), old(1, JSON.stringify({ text: 'x '.repeat(2000) })), old(2e9, JSON.stringify({ a: url, b: url }))])
    await store.run(`ALTER TABLE wstack.meta DELETE WHERE key = 'cleaned' SETTINGS mutations_sync = 1`)
    await collector.scrub()
    const lines = () => ask<{ offset: number; type: string; line: string }>(`SELECT offset, type, line FROM wstack.raw FINAL WHERE agent = $agent AND file = 'p/it\\'s old.jsonl' ORDER BY offset`)
    // the store deletes the old ones in the background
    for (let i = 0; i < 100 && (await lines()).length > 3; i++) await Bun.sleep(100)
    const none = 'data:image/png;base64,[bytes left out]'
    expect((await lines()).map(l => JSON.parse(l.line))).toEqual([{ image_url: none }, { text: 'x '.repeat(2000) }, { a: none, b: none }])
    expect(await ask(`SELECT DISTINCT ts, session, type FROM wstack.raw WHERE agent = $agent AND file LIKE '%old.jsonl' AND offset = 2000000000`)).toEqual([{ ts: '2026-12-22 03:00:00.000', session: 's2', type: 'response_item' }])
    // done: it doesn't look again
    await store.insert('wstack.raw', [old(3e9, JSON.stringify({ image_url: url }))])
    await collector.scrub()
    expect((await lines()).at(-1)!.line).toContain('QUJD')
  }, 60_000)

  test('the rows can be made again from the raw lines', async () => {
    await store.run(`DELETE FROM wstack.blocks WHERE agent = '${agent}'`)
    await collector.remake(agent, 'p/s.jsonl')
    expect(await ask('SELECT count() AS n FROM wstack.blocks FINAL WHERE agent = $agent')).toEqual([{ n: 3 }])
  })
})
