import { describe, expect, test } from 'bun:test'
import { addedLines, chatsOf, HOW_TO, moments, Office, sweepText, type MessageRow } from './sweep.ts'

const START = Date.UTC(2026, 0, 5, 9)
let next = 0
/** A message as every mailbox of the room has it: `became` is what an agent did with it. */
function said(by: string, seconds: number, text: string, { became = {}, everyone = false, chat = 'general', kind = 'text', reminded = 0 }: { became?: Record<string, string>; everyone?: boolean; chat?: string; kind?: string; reminded?: number } = {}): MessageRow[] {
  const id = `m${++next}`
  return ['ada', 'ben', 'cleo'].map(agent => ({
    agent, message_id: id, at: START + seconds * 1000, chat_id: chat, chat, chat_kind: kind, sender_id: by === 'Sam' ? '1' : { ada: '10', ben: '20', cleo: '30' }[by]!, sender: by,
    sender_kind: by === 'Sam' ? 'admin' : by === agent ? 'self' : 'agent', addressed: everyone ? 'everyone' : 'nobody', text, outcome: became[agent] ?? '', reminders: reminded,
  }))
}
const signals = (rows: MessageRow[]) => moments(rows).map(m => m.signals)

describe('the moments', () => {
  test('one question with one answer is nothing special', () => {
    expect(moments([...said('Sam', 0, 'Is the kettle on?', { became: { ben: 'replied' } }), ...said('ben', 5, 'It is.')])).toEqual([])
  })

  test('two agents answered one question, unless it was for everyone', () => {
    const answers = [...said('ada', 5, 'Yes.'), ...said('ben', 6, 'Yes.')]
    expect(signals([...said('Sam', 0, 'Is the kettle on?'), ...answers])).toEqual([['several answered']])
    expect(signals([...said('Sam', 0, 'Is the kettle on, all of you?', { everyone: true }), ...answers])).toEqual([['everyone']])
  })

  test('nobody answered, and a mark is an answer', () => {
    expect(signals(said('Sam', 0, 'Is the kettle on?'))).toEqual([['nobody answered']])
    expect(signals(said('Sam', 0, 'Is the kettle on?', { became: { ada: 'no_reply_needed' } }))).toEqual([])
  })

  test('in pieces, passed on, reminded, failed', () => {
    expect(signals([...said('Sam', 0, 'So'), ...said('Sam', 4, 'is the kettle on?', { became: { ben: 'replied' } }), ...said('ben', 9, 'It is.')])).toEqual([['in pieces']])
    expect(signals([...said('Sam', 0, 'Is it?', { became: { ada: 'passed', ben: 'replied' }, reminded: 1 }), ...said('ben', 9, 'It is.')])).toEqual([['passed', 'reminded']])
    expect(signals([...said('ada', 0, 'Is it?', { became: { ben: 'failed' } })])).toEqual([['failed']])
  })

  test('they come with what was near them, once, and the newest first', () => {
    const rows = [
      ...said('ada', 0, 'long before'),
      ...said('ada', 7200, 'just before'), ...said('Sam', 7210, 'one'), ...said('Sam', 7300, 'two'),
      ...said('Sam', 90_000, 'the next day'),
    ]
    expect(moments(rows).map(m => m.messages.map(x => x.text))).toEqual([['the next day'], ['just before', 'one', 'two']])
  })

  test('DMs and lines stay out', () => {
    expect(chatsOf([...said('Sam', 0, 'psst', { kind: 'dm' }), ...said('Sam', 0, 'psst', { kind: 'line' })])).toEqual([])
  })

  test('as text: who was named, what became of it, what the router said, and how to go on', () => {
    const rows = [...said('Sam', 0, '<@10> or <@99>,\nis it on?', { became: { ben: 'passed' } }), ...said('ada', 5, 'Yes.')]
    const text = sweepText(moments(rows), 7, 25, [{ message_id: rows[0]!.message_id, woke: ['ben'], reason: 'Ben makes the tea' }])
    expect(text).toStartWith(HOW_TO)
    expect(text).toContain('+0s person Sam: @ada or <@99>, is it on?  [ben passed]  <- passed\n      the router woke ben: Ben makes the tea\n+5s agent ada: Yes.\n')
    expect(sweepText([], 1, 25)).toBe('Nothing in the last day stands out in the shared chats, so there is nothing to write.\n')
  })
})

describe('the leak check', () => {
  const office = new Office(
    [
      { sender: 'samwise_g', text: 'could someone water the big plant near the window, Hortensia looks sad' },
      { sender: 'Ada', text: 'it says for (const [i, s] of signals.entries()) there' },
      { sender: 'Ada', text: 'I gave Hortensia some water, and the office in Paris too' },
    ],
    'Ada is in Paris\nfor (const [i, s] of signals.entries()) {',
  )
  const check = (text: string) => office.check(addedLines(text))

  test('words someone wrote, however they are spaced and cased; fewer than five are how everyone talks', () => {
    expect(check('text: "WATER the big  plant, near the window!"').leaks).toEqual([{ line: 1, what: 'words someone wrote', found: 'water the big plant near the window' }])
    expect(check('text: "water the big plant"').leaks).toEqual([])
  })

  test('what the repository says already is no leak, and a path is no sentence', () => {
    expect(check('for (const [i, s] of signals.entries()) {').leaks).toEqual([])
    expect(check('see water/the/big/plant/near.ts').leaks).toEqual([])
  })

  test('senders, ids and addresses, but not made-up ones', () => {
    // put together here, so that this file has no id or address of its own for the check to find
    const [digits, host] = ['1234567890'.repeat(2).slice(0, 18), ['corp', 'io'].join('.')]
    expect(check(`ask Samwise_G\n<@${digits}>\nme@${host} https://${host}/x`).leaks.map(l => `${l.line} ${l.what}`)).toEqual(['1 a sender\'s name', '2 a Discord id', '3 an email address', '3 a web address'])
    expect(check('ask Ada <@900000000000000001>, me@example.com, https://docs.example.com/x').leaks).toEqual([])
  })

  test('a name in the logs is shown, unless the repository has it', () => {
    expect(check('Hortensia is in Paris')).toEqual({ leaks: [], names: [{ line: 1, what: 'a name in the logs', found: 'hortensia' }] })
  })

  test('of a diff, only what it adds', () => {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,3 +3,3 @@ samwise_g\n samwise_g\n-samwise_g\n+fine\n+samwise_g\n'
    expect(check(diff).leaks).toEqual([{ line: 5, what: "a sender's name", found: 'samwise_g' }])
  })
})
