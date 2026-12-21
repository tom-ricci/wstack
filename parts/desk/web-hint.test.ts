import { expect, test } from 'bun:test'
import { webReadHint } from './codex/codex.ts'
import { curlLooksBlocked, fetchLooksBroken, WEB_READ_HINT } from './web-hint.ts'

test('a WebFetch that was refused, got a bot check, or next to nothing looks broken', () => {
  expect(fetchLooksBroken({ code: 403, bytes: 5000, result: 'x' })).toBe(true)
  expect(fetchLooksBroken({ code: 429, bytes: 5000, result: 'x' })).toBe(true)
  expect(fetchLooksBroken({ code: 200, bytes: 120, result: 'x' })).toBe(true)
  expect(fetchLooksBroken({ code: 200, bytes: 9000, result: 'The page only says: Just a moment... checking your browser.' })).toBe(true)
  expect(fetchLooksBroken({ code: 200, bytes: 9000, result: 'It asks you to enable JavaScript to continue.' })).toBe(true)
  // a real page, or a page that doesn't exist
  expect(fetchLooksBroken({ code: 200, bytes: 9000, result: 'The article explains how the scheduler works.' })).toBe(false)
  expect(fetchLooksBroken({ code: 404, bytes: 900, result: 'Not found' })).toBe(false)
  expect(fetchLooksBroken('nonsense')).toBe(false)
})

test('a curl or wget that was blocked, as Claude Code and Codex give its output', () => {
  expect(curlLooksBlocked("curl -s -o /dev/null -w '%{http_code}' https://a.example", '403\n')).toBe(true)
  expect(curlLooksBlocked('curl -sI https://a.example', { stdout: 'HTTP/2 429 \r\nretry-after: 60', stderr: '' })).toBe(true)
  expect(curlLooksBlocked('curl -fsS https://a.example', { stdout: '', stderr: 'curl: (22) The requested URL returned error: 403' })).toBe(true)
  expect(curlLooksBlocked('wget https://a.example', 'ERROR 403: Forbidden.')).toBe(true)
  expect(curlLooksBlocked('curl -s https://a.example', '<title>Attention Required! | Cloudflare</title>')).toBe(true)
  // fine, not a fetch, or a site that doesn't exist
  expect(curlLooksBlocked('curl -sI https://a.example', 'HTTP/2 200 \r\n')).toBe(false)
  expect(curlLooksBlocked('echo 403', '403\n')).toBe(false)
  expect(curlLooksBlocked('curl https://nope.invalid', { stdout: '', stderr: 'curl: (6) Could not resolve host: nope.invalid' })).toBe(false)
  expect(curlLooksBlocked('curl -s https://api.example/items', '{"id": 403, "name": "x"}')).toBe(false)
})

test("Codex's PostToolUse hook: the hint for a blocked curl, only when the office has web_read", () => {
  const blocked = { tool_name: 'Bash', tool_input: { command: "curl -s -w '%{http_code}' https://a.example" }, tool_response: '403\n' }
  const withWebRead = [{ name: 'reply' }, { name: 'web_read' }]
  expect(webReadHint(blocked, withWebRead)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: WEB_READ_HINT } })
  expect(webReadHint(blocked, [{ name: 'reply' }])).toEqual({})
  expect(webReadHint({ ...blocked, tool_response: '200\n' }, withWebRead)).toEqual({})
})
