import { expect, test } from 'bun:test'
import { officeRows } from './office-rows.ts'

const at = Date.parse('2026-12-22T03:00:00Z')

test('odd values are made to fit, and what is no event or message is dropped, not the rest with it', () => {
  const rows = officeRows({
    events: [null, { name: 'tool' }, { name: 'line', id: '1', at: 'soon', agent: 4, attrs: { line: `token ghp_${'a'.repeat(36)}`, deep: { a: 1 }, ok: true } }],
    messages: ['x', { id: 'm', agent: 'ada' }, { id: 'm', agent: 'ada', at, text: 7, files: 'none', nudges: 1e9, missed: true, deliveredAt: 12, outcomeAt: at + 1 }],
  })!
  expect(rows.events).toHaveLength(1)
  expect(rows.events[0]).toMatchObject({ agent: '4', name: 'line', attrs: { line: 'token [credential left out]', deep: '', ok: 'true' } })
  expect(rows.messages).toEqual([
    expect.objectContaining({ message_id: 'm', ts: '2026-12-22T03:00:00.000Z', text: '7', files: [], reminders: 65535, missed: 1, handed_over: null, settled: '2026-12-22T03:00:00.001Z', outcome: '' }),
  ])
  for (const body of [null, 'x', [], {}, { events: 'x' }]) expect(officeRows(body)).toBeNull()
})
