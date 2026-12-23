import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FakeServer } from '@wstack/common/fake.ts'
import { People, type Event, type Question } from './people.ts'
import { FakeOfficeChat } from './test/office.ts'

const TOKENS: Record<string, string> = { 'airlock-token': 'airlock', 'watcher-token': 'watcher' }
const ADMIN = { id: '1', name: 'Sam' }

function office(over: Partial<ConstructorParameters<typeof People>[0]> = {}, attach = true) {
  const server = new FakeServer()
  server.addUser('1', 'Sam')
  server.addUser('2', 'Mallory')
  server.addChannel({ id: '500', kind: 'text', name: 'ops' })
  const chat = new FakeOfficeChat(server)
  const db = join(mkdtempSync(join(tmpdir(), 'people-')), 'people.sqlite')
  const make = () =>
    new People({
      db,
      admins: ['1'],
      opsChannel: '500',
      dmPrograms: ['airlock'],
      program: r => TOKENS[(r.headers.get('authorization') ?? '').replace('Bearer ', '')] ?? null,
      ...over,
    })
  const people = make()
  if (attach) people.attach(chat)
  const call = async <T = any>(method: string, path: string, body?: unknown, token = 'airlock-token') => {
    const response = await people.fetch(
      new Request(`http://manager${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    return { status: response!.status, data: (await response!.json()) as T }
  }
  return { server, chat, people, call, make }
}

const approval = {
  title: 'Run this for someone on GitHub?',
  body: 'someone asks for the tests to be fixed',
  buttons: [
    { id: 'deny', label: 'Deny', style: 'danger' },
    { label: 'Open', url: 'https://github.example/issue/1' },
  ],
  review: { text: 'Fix the failing test in parts/x.', choice: 'approve', label: 'Review' },
}

describe('a program asks the admins, through the office bot', () => {
  test('a card in the ops channel; only an admin answers it, once; the program hears back', async () => {
    const { chat, people, call } = office()
    const made = await call<Question>('POST', '/ask', { title: 'Deploy now?', buttons: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'Not yet' }] })
    expect(made.status).toBe(201)
    expect(made.data).toMatchObject({ status: 'open', title: 'Deploy now?' })
    expect(chat.last('500')).toBe('**Deploy now?**\n[Yes] [Not yet]')

    const waiting = call<Question>('GET', `/ask/${made.data.id}/wait?timeout=5`)
    expect(await people.press(made.data.id, 'yes', { id: '2', name: 'Mallory' })).toBe('Only the admins can answer these.')
    expect(await people.press(made.data.id, 'maybe', ADMIN)).toBe('That button does not answer this card.')
    expect(await people.press(made.data.id, 'yes', ADMIN)).toBeNull()
    const answered = (await waiting).data
    expect(answered.status).toBe('answered')
    expect(answered.answer).toMatchObject({ choice: 'yes', label: 'Yes', by: ADMIN })
    expect(chat.last('500')).toMatch(/^\*\*Deploy now\?\*\*\n\*\*Yes\*\*, by Sam <t:\d+:R>$/)
    expect(await people.press(made.data.id, 'no', ADMIN)).toBe('Already answered: Yes, by Sam.')
  })

  test('the Review button: the admin edits the text, and the answer carries it', async () => {
    const { chat, people, call } = office()
    const { data } = await call<Question>('POST', '/ask', { ...approval, to: { user: '1' } })
    expect(chat.last('dm-1')).toBe('**Run this for someone on GitHub?**\nsomeone asks for the tests to be fixed\n[Deny] [Open ↗] [Review…]')
    expect(people.review(data.id)).toMatchObject({ text: 'Fix the failing test in parts/x.' })
    // pressing Review alone answers nothing: the modal's text does
    expect(await people.press(data.id, 'approve', ADMIN)).toBe('That button does not answer this card.')
    expect(await people.press(data.id, 'approve', ADMIN, 'Fix only the failing test.')).toBeNull()
    const { data: q } = await call<Question>('GET', `/ask/${data.id}`)
    expect(q.answer).toMatchObject({ choice: 'approve', label: 'Review', text: 'Fix only the failing test.' })
    // answered: the link stays, the buttons that answered go
    expect(chat.last('dm-1')).toMatch(/\*\*Review\*\*, by Sam <t:\d+:R> \(edited\)\n\[Open ↗\]$/)
    expect(people.review(data.id)).toBeNull()
  })

  test("the office's own card waits for the bot with its picture, and an admin who can't be reached doesn't keep it from the others", async () => {
    const answers: string[] = []
    const { chat, people, make } = office({ admins: ['1', '2'], onAnswer: (program, _spec, q) => void answers.push(`${program} ${q.answer!.choice}`) }, false)
    const asked = await people.askAdmins('desktop:ada', { title: 'Post it?', buttons: [{ id: 'approve', label: 'Approve' }] }, new Uint8Array([1, 2]))
    // the manager restarts before the bot is up
    const again = make()
    const post = chat.postCard.bind(chat)
    chat.postCard = async (to, card, picture) => {
      if ('user' in to && to.user === '1') throw new Error('Cannot send messages to this user')
      return post(to, card, picture)
    }
    again.attach(chat)
    await Bun.sleep(20)
    expect(chat.last('dm-2')).toBe('**Post it?**\n[Approve]')
    expect(chat.pictures).toEqual([new Uint8Array([1, 2])])
    expect(await again.press(asked.id, 'approve', { id: '2', name: 'Kim' })).toBeNull()
    expect(answers).toEqual(['desktop:ada approve'])
    // no program hears of it, or can look at it
    const events = await again.fetch(new Request('http://manager/events?after=0&timeout=0', { headers: { authorization: 'Bearer airlock-token' } }))
    expect(((await events!.json()) as { events: unknown[] }).events).toEqual([])
  })

  test("what is wrong with a card is said; a program sees only its own; a token is needed", async () => {
    const { call } = office()
    expect((await call('POST', '/ask', { title: '' })).data.error).toContain('title')
    expect((await call('POST', '/ask', { title: 'x', buttons: [] })).data.error).toContain('a button to answer it with')
    expect((await call('POST', '/ask', { title: 'x', buttons: [{ id: 'a b', label: 'A' }] })).data.error).toContain('id')
    expect((await call('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }], to: { user: '2' } })).data.error).toContain('to is')
    // the office's own cards only: every admin's DMs, and a way into a desktop
    expect((await call('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }], to: { admins: true } })).data.error).toContain('to is')
    expect((await call('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }, { label: 'Open', desktop: 'ada' }] })).status).toBe(400)
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, label: `B${i}` }))
    expect((await call('POST', '/ask', { title: 'x', buttons: six })).status).toBe(400)
    const { data } = await call<Question>('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }] })
    expect((await call('GET', `/ask/${data.id}`, undefined, 'watcher-token')).status).toBe(404)
    expect((await call('GET', `/ask/${data.id}`, undefined, 'nobody')).status).toBe(401)
    expect(await office().people.fetch(new Request('http://manager/status'))).toBeNull()
  })

  test('the same key gives the same card back, so a program that restarts does not ask twice', async () => {
    const { server, call } = office()
    const first = await call<Question>('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }], key: 'proposal-7' })
    const again = await call<Question>('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }], key: 'proposal-7' })
    expect(again.data.id).toBe(first.data.id)
    expect(server.messages.filter(m => m.channelId === '500')).toHaveLength(1)
  })

  test('a card asked while the office bot is down is posted when it comes up, and answers survive a restart', async () => {
    const { chat, call, make } = office({}, false)
    const { status, data } = await call<Question>('POST', '/ask', { title: 'Later', buttons: [{ id: 'ok', label: 'OK' }] })
    expect(status).toBe(201)
    expect(chat.last('500')).toBeUndefined()
    // the manager restarts: the card is in the database, and posted once the bot is up
    const after = make()
    after.attach(chat)
    await Bun.sleep(20)
    expect(chat.last('500')).toBe('**Later**\n[OK]')
    expect(await after.press(data.id, 'ok', ADMIN)).toBeNull()
  })

  test('a program posts in its own channel, once per key; one without a channel cannot', async () => {
    const { chat, server, call } = office({ channels: { airlock: '600' } })
    server.addChannel({ id: '600', kind: 'text', name: 'github' })
    const first = await call<{ message: string }>('POST', '/post', { text: 'Fix the typo.', key: 'a-1' })
    expect(first.status).toBe(200)
    expect(chat.last('600')).toBe('Fix the typo.')
    expect((await call<{ message: string }>('POST', '/post', { text: 'Fix the typo.', key: 'a-1' })).data).toEqual(first.data)
    expect(server.messages.filter(m => m.channelId === '600')).toHaveLength(1)
    expect((await call('POST', '/post', { text: 'x' })).status).toBe(400)
    expect((await call('POST', '/post', { text: 'x', key: 'k' }, 'watcher-token')).status).toBe(403)
    expect((await office({ channels: { airlock: '600' } }, false).call('POST', '/post', { text: 'x', key: 'k' })).status).toBe(503)
  })

  test('a program withdraws a card it no longer needs', async () => {
    const { chat, people, call } = office()
    const { data } = await call<Question>('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }] })
    expect((await call<Question>('DELETE', `/ask/${data.id}`, { note: 'done on GitHub' })).data.status).toBe('withdrawn')
    expect(chat.last('500')).toBe('**x**\nWithdrawn: done on GitHub')
    expect(await people.press(data.id, 'a', ADMIN)).toBe('That card was withdrawn.')
  })
})

describe("a program's events", () => {
  test('answers come as events, after the cursor; without one, only what comes from now on', async () => {
    const { people, call } = office()
    const a = (await call<Question>('POST', '/ask', { title: 'a', buttons: [{ id: 'ok', label: 'OK' }] })).data
    const b = (await call<Question>('POST', '/ask', { title: 'b', buttons: [{ id: 'ok', label: 'OK' }] })).data
    await people.press(a.id, 'ok', ADMIN)
    // from now on: the answer to a came before, so the wait ends with b's
    const waiting = call<{ events: Event[]; cursor: number }>('GET', '/events?timeout=5')
    await Bun.sleep(30)
    await people.press(b.id, 'ok', ADMIN)
    const first = (await waiting).data
    expect(first.events.map(e => e.type === 'answer' && e.ask.title)).toEqual(['b'])
    // from the start: both
    const all = (await call<{ events: Event[]; cursor: number }>('GET', '/events?after=0&timeout=0')).data
    expect(all.events.map(e => e.type === 'answer' && e.ask.title)).toEqual(['a', 'b'])
    expect(all.cursor).toBe(first.cursor)
    // another program has none of them
    expect((await call<{ events: Event[] }>('GET', '/events?after=0&timeout=0', undefined, 'watcher-token')).data.events).toEqual([])
  })
})

describe('admins talking to a program in DMs', () => {
  const dm = (text: string, user = ADMIN) => ({
    user,
    channel: 'dm-1',
    message: String(Math.random()),
    text,
    attachments: [{ name: 'shot.png', type: 'image/png', size: 4, url: 'https://cdn.example/shot.png' }],
    at: Date.now(),
  })

  test('a listening program gets the DM, its files through the API, and answers in the DM', async () => {
    const fetched: string[] = []
    const { chat, people, call } = office({ fetcher: (async (url: string) => (fetched.push(url), new Response('png!'))) as unknown as typeof fetch })
    const waiting = call<{ events: Event[]; cursor: number }>('GET', '/events?timeout=5')
    await Bun.sleep(20)
    expect(people.dmIn(dm('what came in today?'))).toBeNull()
    const { events } = (await waiting).data
    expect(events).toHaveLength(1)
    const e = events[0]!
    if (e.type !== 'dm') throw new Error('not a dm')
    expect(e.dm).toMatchObject({ user: ADMIN, text: 'what came in today?', attachments: [{ name: 'shot.png', type: 'image/png', size: 4 }] })
    // the CDN address stays with the manager: a program reaches nothing but the manager
    expect(JSON.stringify(e)).not.toContain('cdn.example')
    const file = await people.fetch(new Request(`http://manager/dm/file?seq=${e.seq}&n=0`, { headers: { authorization: 'Bearer airlock-token' } }))
    expect(await file!.text()).toBe('png!')
    expect(fetched).toEqual(['https://cdn.example/shot.png'])
    expect((await call('GET', `/dm/file?seq=${e.seq}&n=0`, undefined, 'watcher-token')).status).toBe(404)

    expect((await call('POST', '/dm/typing', { user: '1' })).status).toBe(200)
    expect(chat.typing_).toEqual(['1'])
    expect((await call('POST', '/dm', { text: 'Two issues, both quiet.', replyTo: e.dm.message })).status).toBe(200)
    expect(chat.last('dm-1')).toBe('Two issues, both quiet.')
    expect((await call('POST', '/dm', { user: '2', text: 'hi' })).data.error).toContain('only messages the admins')
  })

  test('nobody listening, or no program for DMs: the admin is told; strangers are ignored', async () => {
    const { people } = office()
    expect(people.dmIn(dm('anyone?'))).toContain('No program is listening just now')
    expect(people.dmIn(dm('hello', { id: '2', name: 'Mallory' }))).toBeNull()
    expect(office({ dmPrograms: [] }).people.dmIn(dm('hello'))).toContain('No program here takes messages')
  })

  test('without the office bot, sending fails plainly', async () => {
    const { call } = office({}, false)
    const r = await call('POST', '/dm', { text: 'hi' })
    expect(r.status).toBe(503)
    // an office with no bot set up at all takes no cards either
    const none = await office({ noBot: true }).call('POST', '/ask', { title: 'x', buttons: [{ id: 'a', label: 'A' }] })
    expect(none).toEqual({ status: 503, data: { error: 'this office has no bot to ask people with (bot.enabled in the chart)' } })
  })
})
