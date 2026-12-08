import { describe, expect, test } from 'bun:test'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { enableRemoteControl } from './remote-control.ts'
import { Store } from '@wstack/common/store.ts'

describe('Remote Control for a headless session', () => {
  test("the SDK's session still has enableRemoteControl() (undeclared: a change must fail here)", () => {
    const q = query({ prompt: (async function* () {})() as AsyncIterable<never>, options: { pathToClaudeCodeExecutable: '/nonexistent' } })
    expect(typeof (q as unknown as { enableRemoteControl?: unknown }).enableRemoteControl).toBe('function')
    void q.return?.(undefined)
  })

  test('the first start makes a session in the app; later starts reattach to it and keep it on exit', async () => {
    const store = new Store(':memory:')
    const calls: unknown[] = []
    const session = {
      enableRemoteControl: async (on: boolean, name?: string, options?: object) => (calls.push([on, name, options]), { bridge_session_id: 'cse_1', session_url: 'https://x/cse_1' }),
      renameSession: async (title: string) => void calls.push(['rename', title]),
    }
    expect(await enableRemoteControl(session, store, 'Agent C', () => {})).toBe(true)
    expect(await enableRemoteControl(session, store, 'Agent C', () => {})).toBe(true)
    // and named every time, since a reattached session keeps whatever name it was made with
    expect(calls).toEqual([
      [true, 'Agent C', { keepSessionOnExit: true }],
      ['rename', 'Agent C'],
      [true, 'Agent C', { keepSessionOnExit: true, reattachSessionId: 'cse_1' }],
      ['rename', 'Agent C'],
    ])
  })

  test('a failure forgets the old session, so the next try makes a new one; an SDK without the method is said so', async () => {
    const store = new Store(':memory:')
    store.setFact('rc_session', 'cse_gone')
    const lines: string[] = []
    const failing = { enableRemoteControl: async () => { throw new Error('session not found') } }
    expect(await enableRemoteControl(failing, store, 'Agent C', l => void lines.push(l))).toBe(false)
    expect(store.getFact('rc_session')).toBe('')
    expect(await enableRemoteControl({}, store, 'Agent C', l => void lines.push(l))).toBe('never')
    expect(lines.join('\n')).toContain('no enableRemoteControl')
  })
  test('a login that cannot do Remote Control is said once and not tried again', async () => {
    const lines: string[] = []
    const r = await enableRemoteControl({ enableRemoteControl: async () => { throw new Error('/login') } }, new Store(':memory:'), 'Agent C', l => void lines.push(l))
    expect(r).toBe('never')
    expect(lines.join('\n')).toContain('claude.ai sign-in')
  })
})
