import { expect, test } from 'bun:test'
import type { Switchboard } from './core.ts'
import { testConfig } from './fake.ts'
import { callTool, instructions, toolList } from './tools.ts'

// what an agent is told and offered, and what each tool call does to the harness, written down
// whole: a change to any of it shows as a diff in the snapshot

const full = testConfig({ router: 'http://manager.test', paperCuts: 'forum1' })
const bare = testConfig({ features: { plainHistory: false, pass: false } })

test('the tools an agent is offered, in order, with their descriptions and schemas', () => {
  expect(toolList(full, true, true)).toMatchSnapshot()
  expect(toolList(bare).map(t => t.name)).toMatchSnapshot()
})

test('the instructions, with everything on and with everything off', () => {
  expect(instructions(full)).toMatchSnapshot()
  expect(instructions(bare)).toMatchSnapshot()
})

test('each tool call reaches the harness with these arguments, and answers with what it says', async () => {
  const calls: unknown[] = []
  // a harness that only writes down what it is asked
  const core = new Proxy({}, { get: (_, method) => (...args: unknown[]) => (calls.push([method, args]), `${String(method)} done`) }) as unknown as Switchboard
  const asked: [string, Record<string, unknown>?][] = [
    ['reply', { chat_id: 'c1', text: 'hello', reply_to: 'm1', files: ['/tmp/a.txt'] }],
    ['reply', { chat_id: 'c1', text: 'hello' }],
    ['pass', { chat_id: 'c1', message_id: 'm1', reason: 'not mine', suggest: 'Bo' }],
    ['mark', { chat_id: 'c1', outcome: 'done', message_id: 'm1' }],
    ['mark', { chat_id: 'c1', outcome: 'no_reply_needed' }],
    ['status'],
    ['fetch_messages', { chat_id: 'c1', limit: 5, before: 'm9', after: 'm1', around: 'm5' }],
    ['fetch_messages', { channel: 'c2' }],
    ['search_messages', { text: 'deploy', chat_id: 'c1', limit: 3 }],
    ['react', { chat_id: 'c1', message_id: 'm1', emoji: '🎉' }],
    ['edit_message', { chat_id: 'c1', message_id: 'm1', text: 'fixed' }],
    ['download_attachment', { chat_id: 'c1', message_id: 'm1' }],
    ['create_thread', { chat_id: 'c1', name: 'a thread', message_id: 'm1' }],
    ['create_forum_post', { chat_id: 'f1', title: 'a post', text: 'body', tags: ['bug'] }],
    ['create_forum_post', { chat_id: 'f1', title: 'a post', text: 'body' }],
    ['open_dm', { user_id: 'u1' }],
    ['paper_cut', { title: 't', what: 'w', how_often: 'once', cost: 'time', fix: 'f', tags: ['x'], same_as: 'p1', new: true }],
    ['paper_cut', { title: 't', what: 'w', how_often: 'once', cost: 'time' }],
    ['no_such_tool', {}],
  ]
  const answers = []
  for (const [name, args] of asked) answers.push([name, await callTool(core, name, args)])
  expect(calls).toMatchSnapshot()
  expect(answers).toMatchSnapshot()

  // a harness that fails says so, as an error
  const failing = new Proxy({}, { get: () => () => { throw new Error('the platform is down') } }) as unknown as Switchboard
  expect(await callTool(failing, 'reply', { chat_id: 'c1', text: 'x' })).toEqual({ content: [{ type: 'text', text: 'reply failed: the platform is down' }], isError: true })
})
