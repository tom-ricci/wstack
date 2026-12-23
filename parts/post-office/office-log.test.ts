import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Store } from '@wstack/common/store.ts'
import type { Msg } from '@wstack/common/types.ts'
import { createRouter, type RouterConfig } from '@wstack/router/router.ts'
import { noteRouter, OfficeLogSender, type OfficeEvent, type OfficeMessage } from './office-log.ts'

const AT = Date.parse('2026-12-22T03:00:00Z')
const msg = (id: string, content = 'hi', more: Partial<Msg> = {}): Msg =>
  ({ id, channelId: 'c1', authorId: 'u1', authorName: 'Sam', authorIsBot: false, content, createdAt: AT + Number(id), mentions: [], attachments: [], ...more }) as Msg

/** A collector that keeps what it is sent, and can be down. */
function collector(options: { mostEvents?: number } = {}) {
  const events: OfficeEvent[] = []
  const messages: OfficeMessage[] = []
  const lines: string[] = []
  const state = { down: false, during: () => {} }
  const logs = new OfficeLogSender({
    url: 'http://logs', token: 'office', log: l => lines.push(l), ...options,
    fetch: (async (url: string, init: RequestInit) => {
      expect([url, (init.headers as Record<string, string>).authorization]).toEqual(['http://logs/office', 'Bearer office'])
      state.during()
      if (state.down) return new Response('', { status: 503 })
      const body = JSON.parse(String(init.body)) as { events?: OfficeEvent[]; messages?: OfficeMessage[] }
      events.push(...(body.events ?? []))
      messages.push(...(body.messages ?? []))
      return Response.json({})
    }) as unknown as typeof fetch,
  })
  return { logs, events, messages, lines, state }
}

test('events wait while the collector is down, the newest of them, and it says so once', async () => {
  const c = collector({ mostEvents: 3 })
  c.state.down = true
  for (let i = 0; i < 5; i++) c.logs.note('tool', 'ada', { tool: `t${i}`, error: undefined })
  await c.logs.once()
  await c.logs.once()
  c.state.down = false
  await c.logs.once()
  expect(c.lines).toEqual([expect.stringContaining('not sent'), 'logs: the collector takes them again'])
  expect(c.events.map(e => [e.name, e.attrs.tool ?? e.attrs.count])).toEqual([['tool', 't2'], ['tool', 't3'], ['tool', 't4'], ['events_lost', '2']])
  await c.logs.once()
  expect(c.events).toHaveLength(4)
})

test('an event noted again while it is being sent is sent again, as it is now', async () => {
  const c = collector()
  c.logs.note('handed_over', 'ada', { kind: 'message' }, { id: '7', at: AT })
  let once = true
  c.state.during = () => {
    if (once) c.logs.note('handed_over', 'ada', { kind: 'message', taken_ms: 40 }, { id: '7', at: AT })
    once = false
  }
  await c.logs.once()
  expect(c.events.map(e => [e.id, e.at, e.attrs.taken_ms])).toEqual([['7', AT, undefined], ['7', AT, '40']])
})

test('a mailbox’s record goes in whole the first time, then what changes, also across a restart', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'olog-')), 'record.sqlite')
  let store = new Store(file)
  store.saveChannel({ id: 'c1', kind: 'text', name: 'general' })
  store.insert(msg('1', 'before the logs were on'), 'admin', 'you', 'queued', AT, false)
  const c = collector()
  c.logs.follow('ada', store)
  await c.logs.once()
  expect(c.messages).toMatchObject([{ agent: 'ada', id: '1', chat: 'general', chatKind: 'text', sender: 'Sam', senderKind: 'admin', text: 'before the logs were on', state: 'queued', at: AT + 1 }])
  await c.logs.once()
  expect(c.messages).toHaveLength(1)

  // the collector is down as it is answered, and the manager restarts before it is back
  c.state.down = true
  store.markDelivered('1', AT + 100)
  store.resolve('1', 'replied', AT + 900)
  await c.logs.once()
  store.close()
  store = new Store(file)
  const d = collector()
  d.logs.follow('ada', store)
  await d.logs.once()
  expect(d.messages).toMatchObject([{ id: '1', state: 'resolved', deliveredAt: AT + 100, outcome: 'replied', outcomeAt: AT + 900 }])
})

test('a message that changes while it is being sent is sent again', async () => {
  const store = new Store(':memory:')
  const c = collector()
  c.logs.follow('ada', store)
  store.insert(msg('1'), 'admin', 'you', 'queued', AT, false)
  let once = true
  c.state.during = () => {
    if (once) store.markDelivered('1', AT + 5)
    once = false
  }
  await c.logs.once()
  expect(c.messages.map(m => m.state)).toEqual(['queued', 'delivered'])
})

test('what a stranger wrote, or someone deleted, is not sent: only that it was there', async () => {
  const store = new Store(':memory:')
  const c = collector()
  c.logs.follow('ada', store)
  const files = [{ name: 'a.png', type: 'image/png', size: 1 }] as Msg['attachments']
  store.insert(msg('1', 'buy now', { attachments: files }), 'stranger', 'nobody', 'recorded', null, false)
  store.insert(msg('2', 'oops', { attachments: files }), 'admin', 'nobody', 'context', null, false)
  store.markDeleted('2')
  store.insert(msg('3', 'fine', { attachments: files }), 'admin', 'nobody', 'context', null, false)
  await c.logs.once()
  expect(c.messages.map(m => [m.id, m.text, m.files, m.deleted])).toEqual([['1', '', [], 0], ['2', '', [], 1], ['3', 'fine', ['a.png'], 0]])
})

test('turned off, a record keeps nothing to send; on again, everything goes', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'olog-')), 'record.sqlite')
  const store = new Store(file)
  store.keepUnsent(true)
  store.insert(msg('1'), 'admin', 'you', 'queued', AT, false)
  store.sent(store.unsent(10).map(u => u.seq))
  store.keepUnsent(false)
  store.insert(msg('2'), 'admin', 'you', 'queued', AT, false)
  expect(new Database(file, { readonly: true }).query("SELECT name FROM sqlite_master WHERE name LIKE 'unsent%'").all()).toEqual([])
  store.keepUnsent(true)
  expect(store.unsent(10).map(u => u.message.id)).toEqual(['1', '2'])
})

test('the router’s decisions and passes are noted, with what they cost and whom they woke by their office ids', async () => {
  const config: RouterConfig = { port: 0, model: 'test', agents: [{ id: '101', name: 'Ada' }, { id: '102', name: 'Bo' }, { id: '103', name: 'Cy' }] }
  const used = { model: 'sonnet', input: 900, output: 20, cacheRead: 1, cacheWrite: 2, costUsd: 0.01, apiMs: 1500 }
  const c = collector()
  const names: Record<string, string> = { 101: 'ada', 102: 'bo', 103: 'cy' }
  let answer = '{"wake": ["101"], "reason": "hers"}'
  const router = createRouter(config, async () => ({ text: answer, used }), 0, undefined, undefined, noteRouter(c.logs, id => names[id] ?? id))
  const ask = (id: string) => router.select({ message: { id, where: '#general', sender: 'Sam', senderRole: 'admin', addressed: 'nobody', text: 'private words' }, recent: [], agent: { id: '101', state: 'idle', open: 0 } })
  await ask('m1')
  answer = '{"wake": ["102"]}'
  await router.pass({ message: 'm1', agent: '101', reason: 'not mine' })
  answer = 'no idea'
  await ask('m2')
  await c.logs.once()
  expect(c.events.map(e => [e.name, e.agent, e.attrs])).toEqual([
    ['decision', '', expect.objectContaining({ message_id: 'm1', by: 'model', woke: 'ada', reason: 'hers', cost_usd: '0.01', input_tokens: '900' })],
    ['pass', 'ada', expect.objectContaining({ message_id: 'm1', reason: 'not mine', next: 'bo', cost_usd: '0.01' })],
    // an answer that could not be used was paid for all the same
    ['decision', '', expect.objectContaining({ message_id: 'm2', by: 'fallback', woke: 'ada bo cy', reason: expect.stringContaining('not the JSON'), cost_usd: '0.01' })],
  ])
  // the message itself is in the mailboxes' records, not said again here
  expect(JSON.stringify(c.events)).not.toContain('private words')
})
