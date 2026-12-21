import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BlindDesk, type BlindOptions } from './blind.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function desk(over: Partial<BlindOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wstack-blind-desk-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const started: { runs: { id: string; token: string }[]; gateway: string }[] = []
  const stopped: string[][] = []
  const told: string[] = []
  const options: BlindOptions = {
    stateDir: join(root, 'state'),
    home: join(root, 'home'),
    harness: 'claude',
    defaults: { model: 'claude-opus-5-5', effort: 'high' },
    office: { start: async (runs, gateway) => void started.push({ runs, gateway }), stop: async ids => void stopped.push(ids) },
    gatewayUrl: 'http://10.42.0.7:8791',
    tools: { list: () => [{ name: 'web_read' }, { name: 'reply' }], call: async () => ({ content: [{ type: 'text', text: 'page' }] }) },
    usage: () => 'week 27%',
    tell: t => void told.push(t),
    log: () => {},
    now: () => Date.UTC(2026, 11, 21, 4, 30),
    ...over,
  }
  return { d: new BlindDesk(options), options, started, stopped, told, root }
}
const textOf = (r: { content: { text: string }[] }) => r.content.map(c => c.text).join('\n')
const get = (d: BlindDesk, path: string, token: string, init: RequestInit = {}) =>
  d.fetch(new Request(`http://gw${path}`, { ...init, headers: { authorization: `Bearer ${token}` } }))

describe('blind runs at the desk', () => {
  test('a batch starts a run per prompt, on the agent own model and effort, with a token each', async () => {
    const t = desk()
    const r = await t.d.call('blind_research', { prompt: 'find x', n: 3 })
    expect(r.isError).toBeUndefined()
    expect(textOf(r)).toContain('Started blind batch b-20261221-0430')
    expect(t.started).toHaveLength(1)
    const { runs, gateway } = t.started[0]!
    expect(gateway).toBe('http://10.42.0.7:8791')
    expect(runs.map(r => r.id.replace(/^b-\d{8}-\d{4}-[0-9a-f]{4}/, ''))).toEqual(['-1', '-2', '-3'])
    expect(new Set(runs.map(r => r.token)).size).toBe(3)
    const task = await (await get(t.d, '/blind/run', runs[1]!.token)).json()
    expect(task).toMatchObject({ prompt: 'find x', harness: 'claude', model: 'claude-opus-5-5', effort: 'high' })
    // a model named in the call wins; prompts make one run each
    await t.d.call('blind_research', { prompts: ['a', 'b'], model: 'claude-haiku-5-5' })
    expect(await (await get(t.d, '/blind/run', t.started[1]!.runs[1]!.token)).json()).toMatchObject({ prompt: 'b', model: 'claude-haiku-5-5', effort: 'high' })
    expect((await t.d.call('blind_research', {})).isError).toBe(true)
  })

  test('a report lands in ~/blind, the agent hears of it, and the run token stops working', async () => {
    const t = desk()
    await t.d.call('blind_research', { prompts: ['a', 'b'] })
    const [one, two] = t.started[0]!.runs
    const form = new FormData()
    form.set('report', new Blob(['# a\n']), 'report.md')
    form.set('transcript', new Blob(['{"x":1}\n']), 'transcript.jsonl')
    expect((await get(t.d, '/blind/report', one!.token, { method: 'POST', body: form })).status).toBe(200)
    const batch = one!.id.replace(/-1$/, '')
    expect(readFileSync(join(t.options.home, 'blind', batch, '1.md'), 'utf8')).toBe('# a\n')
    expect(readFileSync(join(t.options.home, 'blind', batch, '1.jsonl'), 'utf8')).toBe('{"x":1}\n')
    expect(t.told[0]).toContain(`Blind run ${one!.id} finished: ~/blind/${batch}/1.md. 1 of 2`)
    expect((await get(t.d, '/blind/run', one!.token)).status).toBe(401)
    const failed = new FormData()
    failed.set('report', new Blob(['']), 'report.md')
    failed.set('error', 'the run ended without writing a report')
    await get(t.d, '/blind/report', two!.token, { method: 'POST', body: failed })
    expect(readFileSync(join(t.options.home, 'blind', batch, '2.md'), 'utf8')).toContain('no report: the run ended without writing a report')
    expect(t.told[1]).toContain("That's all 2 of batch")
    expect(textOf(await t.d.call('blind_status', { batch }))).toMatch(/-1: done.*\n.*-2: failed \(the run ended without writing a report\)/)
  })

  test('runs can be stopped, and the desk still knows them after a restart', async () => {
    const t = desk()
    await t.d.call('blind_research', { prompt: 'x', n: 2 })
    const [one] = t.started[0]!.runs
    expect(textOf(await t.d.call('blind_stop', { run: one!.id }))).toBe(`Stopped ${one!.id}.`)
    expect(t.stopped).toEqual([[one!.id]])
    expect((await get(t.d, '/blind/run', one!.token)).status).toBe(401)
    const again = new BlindDesk(t.options)
    expect(again.inFlight()).toEqual([t.started[0]!.runs[1]!.id])
    expect((await get(again, '/blind/run', t.started[0]!.runs[1]!.token)).status).toBe(200)
    expect((await again.call('blind_stop', {})).isError).toBe(true)
  })

  test('the office failing to start them marks them failed', async () => {
    const t = desk({ office: { start: async () => { throw new Error('no cluster') }, stop: async () => {} } })
    const r = await t.d.call('blind_research', { prompt: 'x' })
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('no cluster')
    expect(textOf(await t.d.call('blind_status', {}))).toContain('failed (could not start: no cluster)')
    expect(existsSync(join(t.options.stateDir, 'blind', 'runs.json'))).toBe(true)
  })
})
