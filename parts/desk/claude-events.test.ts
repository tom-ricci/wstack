import { describe, expect, test } from 'bun:test'
import { claudeEvents } from './claude-events.ts'

describe('claudeEvents', () => {
  test('a message going into the session', () => {
    expect(claudeEvents({ type: 'command_lifecycle', command_uuid: 'u1', state: 'started' })).toEqual([{ type: 'lifecycle', uuid: 'u1', state: 'started' }])
  })

  test('the plan\'s limits, with the reset in ms', () => {
    expect(claudeEvents({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 100 } })).toEqual([
      { type: 'rate-limit', status: 'rejected', resetsAt: 100_000, overage: false },
    ])
    expect(claudeEvents({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', overageStatus: 'allowed' } })).toEqual([
      { type: 'rate-limit', status: 'rejected', overage: true },
    ])
    expect(claudeEvents({ type: 'rate_limit_event' })).toEqual([])
  })

  test('a turn ending', () => {
    expect(claudeEvents({ type: 'result', subtype: 'success' })).toEqual([{ type: 'turn-end', ok: true }])
    expect(claudeEvents({ type: 'result', subtype: 'error_during_execution', errors: ['a', 'b'] })).toEqual([
      { type: 'turn-end', ok: false, error: 'error_during_execution: a; b' },
    ])
  })

  test('the model at work, refused for the limit or not', () => {
    expect(claudeEvents({ type: 'assistant' })).toEqual([{ type: 'activity' }])
    expect(claudeEvents({ type: 'assistant', error: 'rate_limit' })).toEqual([{ type: 'activity', rateLimited: true }])
  })

  test('anything else says nothing', () => {
    expect(claudeEvents({ type: 'system', subtype: 'init' })).toEqual([])
  })
})
