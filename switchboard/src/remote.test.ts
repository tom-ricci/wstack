import { describe, expect, test } from 'bun:test'
import * as realBridge from '@anthropic-ai/claude-agent-sdk/bridge'
import { RemoteMirror, type Bridge, type Handle } from './remote.ts'
import { Store } from './store.ts'

function fakeBridge() {
  const calls: string[] = []
  const written: unknown[] = []
  let opts: Record<string, unknown> = {}
  const handle: Handle & { results: number; states: string[] } = {
    results: 0,
    states: [],
    isConnected: () => true,
    write: m => void written.push(m),
    sendResult() { this.results++ },
    reportState(s) { this.states.push(s) },
    getSequenceNum: () => 7,
    reconnectTransport: async () => void calls.push('reconnect'),
    flush: async () => {},
    close: () => void calls.push('close'),
  }
  const bridge: Bridge = {
    createCodeSession: async (_b, _t, title) => (calls.push(`create ${title}`), 'cse_1'),
    fetchRemoteCredentials: async id => (calls.push(`creds ${id}`), { worker_jwt: 'jwt', api_base_url: 'https://x', expires_in: 3600, worker_epoch: 2 }),
    attachBridgeSession: async o => ((opts = o), calls.push(`attach ${o.sessionId} from ${o.initialSequenceNum}`), handle),
  }
  return { bridge, calls, written, handle, opts: () => opts }
}

describe('Remote Control for a headless session', () => {
  test('the SDK still exports the bridge functions this relies on (alpha: a change must fail here)', () => {
    for (const name of ['createCodeSession', 'fetchRemoteCredentials', 'attachBridgeSession']) expect(typeof (realBridge as Record<string, unknown>)[name]).toBe('function')
  })

  test('one session per agent: made once, then reattached after a restart, from where it was', async () => {
    const store = new Store(':memory:')
    const a = fakeBridge()
    const first = new RemoteMirror(a.bridge, store, 'Agent C', () => {}, () => 'token')
    await first.start()
    first.observe({ type: 'assistant', message: { content: [] } })
    await first.stop()
    const b = fakeBridge()
    const second = new RemoteMirror(b.bridge, store, 'Agent C', () => {}, () => 'token')
    await second.start()
    await second.stop()
    expect(a.calls.slice(0, 3)).toEqual(['create Agent C', 'creds cse_1', 'attach cse_1 from 0'])
    expect(b.calls.slice(0, 2)).toEqual(['creds cse_1', 'attach cse_1 from 7'])
  })

  test('out: messages are mirrored and a result ends the turn; in: typed prompts and stop come back', async () => {
    const f = fakeBridge()
    const m = new RemoteMirror(f.bridge, new Store(':memory:'), 'Agent C', () => {}, () => 'token')
    const prompts: unknown[] = []
    let stops = 0
    m.onPrompt = c => void prompts.push(c)
    m.onInterrupt = () => void stops++
    await m.start()
    m.observe({ type: 'command_lifecycle', command_uuid: 'u', state: 'started' })
    m.prompt('u', 'hello')
    m.observe({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } })
    m.observe({ type: 'stream_event' })
    m.observe({ type: 'result', subtype: 'success' })
    expect(f.written.map(w => (w as { type: string }).type)).toEqual(['user', 'assistant'])
    expect(f.handle.results).toBe(1)
    expect(f.handle.states).toEqual(['running', 'idle'])
    const o = f.opts() as { onInboundMessage: (x: unknown) => void; onInterrupt: () => void }
    o.onInboundMessage({ type: 'user', message: { content: 'what are you doing?' } })
    o.onInterrupt()
    expect(prompts).toEqual(['what are you doing?'])
    expect(stops).toBe(1)
    await m.stop()
  })

  test('without a login it waits and tries again, without throwing', async () => {
    const lines: string[] = []
    const m = new RemoteMirror(fakeBridge().bridge, new Store(':memory:'), 'Agent C', l => void lines.push(l), () => null)
    await m.start()
    await m.stop()
    expect(lines.join('\n')).toContain('no Claude login')
  })
})
