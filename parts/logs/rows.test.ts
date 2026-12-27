import { describe, expect, test } from 'bun:test'
import { clean } from './clean.ts'
import { pieceRows } from './logs.ts'
import { addLine, emptyRows, telemetryRows } from './rows.ts'

const source = { agent: 'ada', harness: 'claude', file: 'p/s.jsonl', offset: 0, at: Date.parse('2026-12-01T00:00:00Z') }
const rowsOf = (...lines: object[]) => {
  const rows = emptyRows()
  for (const line of lines) addLine(rows, source, JSON.stringify(line))
  return rows
}
const at = '2026-12-22T03:00:00.000Z'
const said = { sessionId: 's1', timestamp: at }

describe('the rows of a line', () => {
  test('a response makes a block, and a tool call its own row', () => {
    const usage = { input_tokens: 2, output_tokens: 139, cache_read_input_tokens: 9, cache_creation_input_tokens: 79, output_tokens_details: { thinking_tokens: 107 } }
    const rows = rowsOf({
      ...said,
      type: 'assistant',
      uuid: 'u1',
      requestId: 'req_1',
      effort: 'high',
      toolInputStreamMs: 97,
      message: { id: 'msg_1', model: 'claude-x', stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cd x && rg foo | head', description: 'Look' } }] },
    })
    expect(rows.blocks).toHaveLength(1)
    expect(rows.blocks[0]).toMatchObject({ agent: 'ada', session: 's1', ts: at, message_id: 'msg_1', uuid: 'u1:0', kind: 'tool_use', model: 'claude-x', output_tokens: 139, thinking_tokens: 107, cache_read_tokens: 9, cache_write_tokens: 79, tool_input_ms: 97 })
    expect(rows.tool_calls[0]).toMatchObject({ tool_id: 't1', name: 'Bash', mcp_server: '', programs: ['rg', 'head'], description: 'Look', background: 0 })
  })

  test('a result says whether it failed, with which code, and what was missing', () => {
    const result = (content: string, is_error: boolean, toolUseResult: unknown) =>
      rowsOf({ ...said, type: 'user', uuid: 'u', promptId: 'p1', toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error, content }] } })
    const bad = result('Exit code 127\n/bin/bash: line 1: helm: command not found', true, 'Error: ...')
    expect(bad.tool_results[0]).toMatchObject({ tool_id: 't1', prompt_id: 'p1', is_error: 1, exit_code: 127, missing: ['helm'] })
    expect(result('fine', false, { stdout: 'fine', stderr: '' }).tool_results[0]).toMatchObject({ is_error: 0, exit_code: 0, error: '', missing: [] })
    expect(result('a file', false, { type: 'text' }).tool_results[0]!.exit_code).toBeNull()
    // a result isn't something said to the agent
    expect(bad.prompts).toEqual([])
  })

  test('a prompt says who it is from, by the office’s channel tag', () => {
    const text = '<channel source="discord" chat_id="1" message_id="2" sender="Sam" sender_role="admin">\nhello\n</channel>'
    const rows = rowsOf({ ...said, type: 'user', uuid: 'u2', promptId: 'p1', promptSource: 'sdk', message: { role: 'user', content: text } }, { ...said, type: 'user', uuid: 'u3', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'a note' }] } })
    expect(rows.prompts[0]).toMatchObject({ channel: 'discord', chat_id: '1', message_id: '2', sender: 'Sam', sender_role: 'admin', hidden: 0, text })
    expect(rows.prompts[1]).toMatchObject({ channel: '', sender: '', hidden: 1, text: 'a note' })
  })

  test('what the harness says happened is an event', () => {
    const rows = rowsOf({ ...said, type: 'system', subtype: 'turn_duration', durationMs: 2364, uuid: 'u4' })
    expect(rows.events).toEqual([{ agent: 'ada', session: 's1', ts: at, source: 'transcript', name: 'turn_duration', id: 'u4', attrs: { durationMs: '2364' } }])
  })

  test('every line is kept, also one nobody can read, one with no time and one from Codex', () => {
    const rows = emptyRows()
    addLine(rows, source, '{"half a li')
    addLine(rows, source, '{"type":"mode","mode":"normal"}')
    addLine(rows, source, '{"type":"assistant","message":{"content":[null,7]}}')
    addLine(rows, { ...source, harness: 'codex' }, '{"type":"response_item","payload":{}}')
    expect(rows.raw.map(r => r.type)).toEqual(['unreadable', 'mode', 'assistant', 'response_item'])
    expect(rows.raw[1]!.ts).toBe('2026-12-01T00:00:00.000Z')
    expect(rows.blocks).toEqual([])
  })

  test('each line of a piece has its own place in the file, in bytes', () => {
    const lines = ['{"type":"mode","m":"é"}', '{"type":"mode"}']
    const rows = pieceRows('ada', { harness: 'claude', file: 'f', offset: 100, at: 0, text: lines.join('\n') })
    expect(rows.raw.map(r => r.offset)).toEqual([100, 100 + Buffer.byteLength(lines[0]!) + 1])
  })
})

describe('what is left out', () => {
  test('files, signatures and credentials; the line stays JSON', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`
    const line = JSON.stringify({ image: { type: 'base64', data: 'QUJD'.repeat(500) }, block: { signature: 'x'.repeat(300) }, out: `token ${token} and\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----` })
    expect(JSON.parse(clean(line))).toEqual({ image: { type: 'base64', data: '[1500 bytes left out]' }, block: { signature: '' }, out: 'token [credential left out] and\n[credential left out]' })
  })

  test('files however Codex has them: a data: URL, a tool’s output as text, the middle of a line too long to send whole', () => {
    const file = 'QUJD'.repeat(500)
    const line = JSON.stringify({ output: [{ type: 'input_image', image_url: `data:image/png;base64,${file}==` }, { type: 'input_text', text: `{"audio":{"data":"${file}"}} done.` }] })
    expect(JSON.parse(clean(line))).toEqual({
      output: [{ type: 'input_image', image_url: 'data:image/png;base64,[1501 bytes left out]' }, { type: 'input_text', text: '{"audio":{"data":"[1500 bytes left out]"}} done.' }],
    })
    expect(clean(`${file}"}]}`)).toBe('[1500 bytes left out]"}]}')
  })

  test('ordinary text is left alone', () => {
    const line = JSON.stringify({ text: 'a disk-usage-report-of-a-very-long-name-that-goes-on-and-on, sha256:c52c6d004b4aa8e198b915b142604d6cd1f54a7507c8f506b8b22432b9c56507' })
    expect(clean(line)).toBe(line)
  })
})

test('telemetry becomes events, without who is signed in', () => {
  const attributes = [
    { key: 'event.sequence', value: { stringValue: '11' } },
    { key: 'session.id', value: { stringValue: 's1' } },
    { key: 'user.email', value: { stringValue: 'someone@example.com' } },
    { key: 'duration_ms', value: { intValue: 940 } },
    { key: 'request_id', value: { stringValue: 'req_1' } },
  ]
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: '1797908725257000000', body: { stringValue: 'claude_code.api_request' }, attributes }] }] }] }
  const [event] = telemetryRows('ada', body)
  expect(event).toMatchObject({ agent: 'ada', session: 's1', source: 'telemetry', name: 'claude_code.api_request', ts: '2026-12-22T03:05:25.257Z' })
  expect(event!.attrs).toEqual({ 'event.sequence': '11', 'session.id': 's1', duration_ms: '940', request_id: 'req_1' })
  // the same record again is the same event
  expect(telemetryRows('ada', body)[0]!.id).toBe(event!.id)
  expect(telemetryRows('ada', null)).toEqual([])
})
