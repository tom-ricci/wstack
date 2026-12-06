import { describe, expect, test } from 'bun:test'
import { Senders } from './senders.ts'

describe('Senders', () => {
  const senders = new Senders()
  senders.add('agent-token-0123456789abcdef', { kind: 'agent', name: 'ada' })
  senders.add('program-token-0123456789abcdef', { kind: 'program', name: 'idle-nudge' })

  test('a token names its sender, only for its own kind', () => {
    expect(senders.who('agent-token-0123456789abcdef', 'agent')).toEqual({ kind: 'agent', name: 'ada' })
    expect(senders.who('agent-token-0123456789abcdef', 'program')).toBeNull()
    expect(senders.who('program-token-0123456789abcdef', 'agent')).toBeNull()
    expect(senders.who('nobody-0123456789abcdefgh', 'agent')).toBeNull()
    expect(senders.who('', 'agent')).toBeNull()
  })

  test('a bearer header is read the same way', () => {
    const req = (auth?: string) => new Request('http://po/', auth ? { headers: { authorization: auth } } : {})
    expect(senders.bearer(req('Bearer program-token-0123456789abcdef'), 'program')?.name).toBe('idle-nudge')
    expect(senders.bearer(req('program-token-0123456789abcdef'), 'program')).toBeNull()
    expect(senders.bearer(req(), 'program')).toBeNull()
  })

  test('short and shared tokens are refused', () => {
    expect(() => senders.add('short', { kind: 'agent', name: 'bo' })).toThrow(/shorter/)
    expect(() => senders.add('agent-token-0123456789abcdef', { kind: 'program', name: 'x' })).toThrow(/same token as agent ada/)
  })
})
