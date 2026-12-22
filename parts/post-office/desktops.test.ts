import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Config } from '@wstack/common/config.ts'
import { FakeServer, FakeTransport, testConfig } from '@wstack/common/fake.ts'
import { Store } from '@wstack/common/store.ts'
import type { Notification } from '@wstack/common/types.ts'
import { linkedSide } from '@wstack/desk/linked.ts'
import { Desktops } from './desktops.ts'
import { People } from './people.ts'
import { PostOffice } from './postoffice.ts'
import { FakeOfficeChat } from './test/office.ts'

const ALL_OFF = { plainHistory: true, pass: false, interrupt: false, addressedOnly: false, handoff: false }
const SAM = { id: '1', name: 'Sam' }
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c()
})

/** A post office with one agent, its desk and its desktop's screen, and the office bot. */
async function world(open = true, agents = ['ada']) {
  const dir = mkdtempSync(join(tmpdir(), 'desktops-'))
  const server = new FakeServer()
  for (const [id, name] of [['1', 'Sam'], ['2', 'Kim'], ['3', 'Mallory']] as const) server.addUser(id, name)
  server.addUser('botA', 'Ada', true)
  const chat = new FakeOfficeChat(server)
  const people = new People({
    db: join(dir, 'people.sqlite'),
    admins: ['1', '2'],
    program: () => 'airlock',
    onAnswer: (program, spec, question) => {
      const found = Desktops.answered(program, spec, question)!
      office.mailboxes.get(found.agent)!.core.adminAnswered('desktop_answer', found.answer.by, found.answer.decision, found.answer.text)
    },
  })
  people.attach(chat)
  const config = testConfig({ stateDir: '', admins: ['1', '2'], features: ALL_OFF })
  const office: PostOffice = new PostOffice({
    dir,
    mailboxes: [{ id: 'ada', config, linkToken: 'ada-token-0123456789abcdef' }],
    transportFor: () => new FakeTransport(server, server.users.get('botA')!),
    desktops: new Desktops({ people, agents, open, name: () => 'Ada' }),
  })
  const http = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r, s) => office.server.upgrade(r, s), websocket: office.server.websocket })
  const screen = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(new Uint8Array([7, 7])) })
  process.env.SCREEN_RELAY_URL = `http://127.0.0.1:${screen.port}`
  cleanup.push(() => delete process.env.SCREEN_RELAY_URL, () => screen.stop(true), () => http.stop(true), () => office.stop())
  await office.start()
  const got: Notification[] = []
  const agentConfig: Config = { ...config, token: '', stateDir: join(dir, 'agent'), postOffice: `ws://127.0.0.1:${http.port}/link`, linkToken: 'ada-token-0123456789abcdef' }
  const side = linkedSide(agentConfig, new Store(join(dir, 'agent.sqlite')), () => {}, {
    deliver: n => (got.push(n), true),
    say: () => true,
    permissionAnswer: () => {},
    startAfresh: () => {},
  })
  cleanup.push(() => side.stop())
  await side.start()
  const call = async (name: string, args: Record<string, unknown>) => (await side.call(name, args)).content[0]!.text
  const last = (n: number) => (server.messages.filter(m => m.channelId === `dm-${n}`).at(-1)?.content ?? '')
  const id = () => (people as unknown as { db: { query(q: string): { get(): { id: string } } } }).db.query("SELECT id FROM asks WHERE status = 'open'").get()?.id
  const heard = async () => {
    for (let i = 0; i < 200 && !got.length; i++) await Bun.sleep(10)
    return got.shift()
  }
  return { people, chat, side, call, last, id, heard, got }
}

describe("asking the admins about an agent's desktop", () => {
  test('desktop_confirm: a card to every admin with a picture, and the first answer reaches the agent', async () => {
    const { people, chat, call, last, id, heard, got } = await world()
    const told = await call('desktop_confirm', { action: 'Post "Hello" on example.com as @norm' })
    expect(told).toContain("Don't do it before then.")
    for (const admin of [1, 2]) expect(last(admin)).toBe('**Ada asks before it does this**\nPost "Hello" on example.com as @norm\n[Approve] [Deny] [Open desktop] [Deny and say why…]')
    // taken by the desk, not handed over by the agent
    expect(chat.pictures).toEqual([new Uint8Array([7, 7]), new Uint8Array([7, 7])])
    expect(got).toEqual([])

    const ask = id()!
    expect(await people.press(ask, 'approve', { id: '3', name: 'Mallory' })).toContain('Only the admins')
    expect(await people.press(ask, 'approve', SAM)).toBeNull()
    expect(await people.press(ask, 'deny', { id: '2', name: 'Kim' })).toBe('Already answered: Approve, by Sam.')
    const answer = (await heard())!
    expect(answer.meta).toMatchObject({ kind: 'desktop_answer', sender: 'Sam', sender_role: 'admin', user_id: '1', decision: 'approved' })
    expect(answer.content).toContain('Sam approved it.')
    // it may be another conversation by now
    expect(answer.content).toContain('You had asked:\nPost "Hello" on example.com as @norm')
    for (const admin of [1, 2]) expect(last(admin)).toContain('**Approve**, by Sam')
  })

  test('no, with why', async () => {
    const { people, call, id, heard, last } = await world()
    await call('desktop_confirm', { action: 'Delete the draft' })
    await people.press(id()!, 'note', SAM, 'Keep it, rename it instead')
    const answer = (await heard())!
    expect(answer.meta.decision).toBe('denied')
    expect(answer.content).toStartWith("Sam said no: don't do it. They wrote:\nKeep it, rename it instead")
    expect(last(1)).toContain(': Keep it, rename it instead')
  })

  test('desktop_help: done, cannot, or an answer in words', async () => {
    const { people, call, id, heard, last } = await world()
    for (const [choice, text, decision, says] of [
      ['done', undefined, 'done', 'Sam has done it on your desktop.'],
      ['no', undefined, 'declined', "Sam can't do it."],
      ['note', 'Use the other account', 'answered', 'Sam answered:\nUse the other account'],
    ] as const) {
      await call('desktop_help', { need: 'Sign in to example.com' })
      expect(last(1)).toContain("**Ada needs you at its desktop**\nSign in to example.com\n[Open desktop] [Done] [Can't do it] [Answer in words…]")
      await people.press(id()!, choice, SAM, text)
      const answer = (await heard())!
      expect(answer.meta.decision).toBe(decision)
      expect(answer.content).toStartWith(says)
    }
  })

  test('asking again withdraws the card before, so nobody approves what is no longer there', async () => {
    const { people, call, id } = await world()
    await call('desktop_confirm', { action: 'Post the first draft' })
    const first = id()!
    await call('desktop_confirm', { action: 'Post the second draft' })
    expect(id()).not.toBe(first)
    expect(await people.press(first, 'approve', SAM)).toBe('That card was withdrawn.')
  })

  test('what an agent is offered: help only when an admin can get in, and nothing without a desktop', async () => {
    const shut = await world(false)
    expect(shut.side.tools().map(t => t.name).filter(n => n.startsWith('desktop'))).toEqual(['desktop_confirm'])
    await shut.call('desktop_confirm', { action: 'Post it' })
    expect(shut.last(1)).not.toContain('Open desktop')
    const none = await world(true, [])
    expect(none.side.tools().map(t => t.name).filter(n => n.startsWith('desktop'))).toEqual([])
    expect(none.side.instructions()).not.toContain('desktop_answer')
    expect(await none.call('desktop_confirm', { action: 'Post it' })).toContain('you have no desktop')
  })

  test('says what is wrong with a call: nothing asked, too long, a desktop that is not up', async () => {
    const { call, id } = await world()
    expect(await call('desktop_confirm', { action: ' ' })).toContain("say what you're about to do")
    expect(await call('desktop_help', { need: 'x'.repeat(1501) })).toContain('under 1500 characters')
    process.env.SCREEN_RELAY_URL = 'http://127.0.0.1:1'
    expect(await call('desktop_help', { need: 'Sign in' })).toContain("the desktop isn't answering")
    expect(id()).toBeUndefined()
  })
})
