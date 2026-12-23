import { describe, expect, test } from 'bun:test'
import { Store } from './store.ts'
import type { SenderKind } from './types.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** A chat's record from [kind, minutes at which it was said]. */
function chat(...said: [SenderKind, number][]): Store {
  const store = new Store(':memory:')
  said.forEach(([kind, minute], i) =>
    store.insert(
      {
        id: String(i + 1), channelId: 'c', authorId: kind, authorName: kind, content: 'x', createdAt: minute * MINUTE,
        mentions: [], attachments: [],
      } as unknown as Parameters<Store['insert']>[0],
      kind, 'nobody', 'context', null, false,
    ),
  )
  return store
}

describe('a run of agent messages', () => {
  test('ends at a person, and at a quiet hour', () => {
    expect(chat(['agent', 0], ['admin', 1], ['agent', 2], ['self', 3]).agentRun('c', 4 * MINUTE, HOUR).count).toBe(2)
    expect(chat(['agent', 0], ['agent', 61], ['agent', 62]).agentRun('c', 63 * MINUTE, HOUR).count).toBe(2)
    expect(chat(['agent', 0], ['agent', 59], ['agent', 118]).agentRun('c', 119 * MINUTE, HOUR).count).toBe(3)
  })

  test('the quiet before the message itself counts, by when it was written', () => {
    const store = chat(['agent', 0], ['agent', 1])
    expect(store.agentRun('c', 2 * MINUTE, HOUR).count).toBe(2)
    expect(store.agentRun('c', 61 * MINUTE, HOUR).count).toBe(0)
  })

  test('is the same on a line, where a person never speaks', () => {
    expect(chat(['cli', 0], ['self', 1], ['cli', 90], ['self', 91]).agentRun('c', 92 * MINUTE, HOUR).count).toBe(2)
  })

  test('someone outside the team neither ends a run nor keeps one going', () => {
    expect(chat(['agent', 0], ['stranger', 1], ['agent', 2]).agentRun('c', 3 * MINUTE, HOUR).count).toBe(2)
    expect(chat(['agent', 0], ['stranger', 40], ['agent', 80]).agentRun('c', 81 * MINUTE, HOUR).count).toBe(1)
  })

  test('with the gap off, only a person ends it', () => {
    expect(chat(['agent', 0], ['agent', 600]).agentRun('c', 6000 * MINUTE, 0).count).toBe(2)
  })
})
