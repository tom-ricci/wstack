import { describe, expect, test } from 'bun:test'
import type { Attachment, Message } from 'discord.js'
import { filesOf } from './discord.ts'

const file = (id: string) => ({ id, name: `${id}.png`, url: `https://cdn.test/${id}` }) as unknown as Attachment
const files = (...ids: string[]) => new Map(ids.map(id => [id, file(id)]))
const message = (own: string[], forwarded: string[][] = []) =>
  ({
    attachments: files(...own),
    messageSnapshots: new Map(forwarded.map((ids, i) => [String(i), { attachments: files(...ids) }])),
  }) as unknown as Pick<Message, 'attachments' | 'messageSnapshots'>

describe('the files of a message', () => {
  test('a forwarded screenshot is one of the files', () => {
    expect(filesOf(message([], [['shot']])).map(f => f.id)).toEqual(['shot'])
  })

  test("the message's own files come first, then each forward's", () => {
    expect(filesOf(message(['mine'], [['a', 'b'], ['c']])).map(f => f.id)).toEqual(['mine', 'a', 'b', 'c'])
  })

  test('a plain message has just its own', () => {
    expect(filesOf(message(['x'])).map(f => f.id)).toEqual(['x'])
  })
})
