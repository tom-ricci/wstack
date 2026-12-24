import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'events'
import { Collection, MessageFlags, type Client } from 'discord.js'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ManagerBot, type commands } from './bot.ts'
import { botIdOfToken, createManager, DeskAway, fillBotIds, kubernetesRunner, postsOf, type ManagedAgent, type ManagerConfig, type Runner } from './manager.ts'

const agents: ManagedAgent[] = [
  { id: '101', name: 'Ada', mailbox: 'ada', pod: 'agent-ada-0', statefulSet: 'agent-ada' },
  { id: '102', name: 'Bo', mailbox: 'bo', pod: 'agent-bo-0', statefulSet: 'agent-bo' },
]
const config = { agents, port: 0, model: 'x' } as never
const runner: Runner = {
  running: async a => a.name === 'Ada',
  start: async () => {},
  logs: async (a, lines) => `${a.pod}: last ${lines} lines`,
}

describe('what the admins ask the manager', () => {
  test('agents are found by their id in the office, their bot id or their name', async () => {
    const m = createManager(config, runner)
    expect(m.agents()).toEqual([{ id: 'ada', name: 'Ada' }, { id: 'bo', name: 'Bo' }])
    for (const name of ['ada', '101', 'ADA']) expect((await m.logs(name, 5)).text).toBe('agent-ada-0: last 5 lines')
    expect(await m.logs('nobody')).toEqual({ action: 'unknown agent' })
    expect(await createManager(config, { running: async () => true, start: async () => {} }).logs('ada')).toEqual({ action: 'this runner cannot read logs' })
  })

  test('status says what the post office knows of each mailbox', async () => {
    const m = createManager(config, runner, () => {}, {
      mailbox: a => (a.mailbox === 'ada' ? { linked: true, parked: false, open: 1, session: 'idle' } : undefined),
    })
    expect(await m.status()).toEqual([
      { id: 'ada', name: 'Ada', running: true, lastReport: null, freshStarts: 0, mailbox: { linked: true, parked: false, open: 1, session: 'idle' } },
      { id: 'bo', name: 'Bo', running: false, lastReport: null, freshStarts: 0 },
    ])
  })

  test("an agent that isn't signed in: the admins are told how to sign it in, by its id in the office", async () => {
    const notices: string[] = []
    const m = createManager(config, runner, () => {}, { notice: n => void notices.push(`${n.text} [${n.actions}]`) })
    const error = 'error: Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again'
    expect(await m.report({ agent: '101', event: 'failed', error })).toEqual({ action: 'noted' })
    expect(notices).toEqual([expect.stringContaining("Ada isn't signed in")])
    expect(notices[0]).toContain('`/wstack login agent:ada`')
    expect(notices[0]).toEndWith('[restart]')
  })

  test('status says when a login runs out, and a sign-in has the date read again', async () => {
    const signedIn: string[] = []
    const m = createManager(config, runner, () => {}, {
      loginExpiresAt: a => (a.mailbox === 'ada' ? 1_800_000_000_000 : undefined),
      signedIn: a => void signedIn.push(a.mailbox!),
      desk: async (_, method, args) => (method === 'login-code' ? { ok: (args as { code: string }).code === 'good', message: '' } : { off: 'nothing to pair' }),
    })
    expect((await m.status()).map(s => s.loginExpiresAt)).toEqual([1_800_000_000_000, undefined])
    await m.loginCode('ada', 'typo')
    expect(signedIn).toEqual([])
    await m.loginCode('ada', 'good')
    expect(signedIn).toEqual(['ada'])
  })

  test('a loop its model finds is passed on for the agents and the people, and noted in the logs', async () => {
    const verdicts: unknown[] = []
    const notes: unknown[] = []
    const service = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async r => Response.json({ loop: new URL(r.url).pathname === '/loop', why: 'thanks' }) })
    try {
      const logs = { note: (name: string, agent: string, attrs: object) => void notes.push([name, agent, attrs]) } as never
      const m = createManager({ agents, port: 0, model: 'x', decide: service.url.href } as never, runner, () => {}, { loop: v => void verdicts.push(v) }, logs)
      const messages = [{ id: 'm30', line: '10:00 Ada (agent): thanks' }]
      await m.loop({ chat: 'c1', where: '#general', message: 'm30', at: 30, run: 30, since: 1, every: 30, warnings: 5, messages })
      expect(verdicts).toEqual([{ chat: 'c1', where: '#general', verdict: 'told', why: 'thanks', at: 30, since: 1, warning: { n: 1, of: 5 } }])
      expect(notes).toEqual([['loop_check', '', expect.objectContaining({ chat_id: 'c1', message_id: 'm30', run: 30, verdict: 'told', why: 'thanks' })]])
    } finally {
      await service.stop(true)
    }
  })

  test("a sign-in and the signing keys are asked of the agent's desk", async () => {
    const calls: string[] = []
    const m = createManager(config, runner, () => {}, {
      desk: async (a, method, args) => {
        calls.push(`${a.mailbox} ${method} ${JSON.stringify(args ?? null)}`)
        if (a.mailbox === 'bo') throw new DeskAway("Bo's desk is not linked just now")
        if (method === 'login-start') return { url: 'https://claude.example/oauth/authorize?x' }
        if (method === 'login-code') return { ok: true, message: 'Login successful.' }
        // a Claude agent: nothing to pair
        if (method === 'remote-control-pair') return { off: 'a claude session needs no pairing' }
        return { key: 'ssh-ed25519 AAAA ada' }
      },
    })
    expect(await m.login('ada')).toEqual({ action: 'waiting for the code', name: 'Ada', url: 'https://claude.example/oauth/authorize?x' })
    expect(await m.loginCode('ada', 'abc#def')).toEqual({ action: 'signed in', ok: true, message: 'Login successful.' })
    expect(await m.signingKeys()).toEqual([
      { id: 'ada', name: 'Ada', key: 'ssh-ed25519 AAAA ada' },
      { id: 'bo', name: 'Bo', key: null, error: "Bo's desk is not linked just now" },
    ])
    await expect(m.login('bo')).rejects.toThrow('not linked')
    expect(calls).toEqual(['ada login-start {"console":false}', 'ada login-code {"code":"abc#def"}', 'ada remote-control-pair null', 'ada signing-key null', 'bo signing-key null', 'bo login-start {"console":false}'])
    // without a post office there is no desk to ask
    await expect(createManager(config, runner).login('ada')).rejects.toThrow('not behind a post office')
  })

  test("a Codex agent with Remote Control is paired as it signs in, and more devices with pairDevice", async () => {
    const m = createManager(config, runner, () => {}, {
      desk: async (a, method) => {
        if (method === 'login-code') return { ok: true, message: 'signed in with ChatGPT' }
        if (a.mailbox === 'bo') throw new Error('remote control pairing is unavailable until enrollment completes')
        return { code: 'K7QP-2M9X', expiresAt: 1_800_000_600_000, name: 'agent-ada-0' }
      },
    })
    const pairing = { code: 'K7QP-2M9X', expiresAt: 1_800_000_600_000, device: 'agent-ada-0' }
    expect(await m.loginCode('ada', '')).toEqual({ action: 'signed in', ok: true, message: 'signed in with ChatGPT', pairing })
    expect(await m.pairDevice('ada')).toEqual({ action: 'pairing code', name: 'Ada', ...pairing })
    // no code yet: the sign-in still worked, and says why
    expect(await m.loginCode('bo', '')).toEqual({ action: 'signed in', ok: true, message: 'signed in with ChatGPT', pairing: { error: 'remote control pairing is unavailable until enrollment completes' } })
    expect(await m.pairDevice('bo')).toEqual({ action: 'remote control pairing is unavailable until enrollment completes', name: 'Bo', error: 'remote control pairing is unavailable until enrollment completes' })
    expect(await m.pairDevice('cy')).toEqual({ action: 'unknown agent' })
  })

  test("an admin's message goes to the agent's mailbox as a local one", () => {
    const told: string[] = []
    const m = createManager(config, runner, () => {}, { tell: (a, from, text) => (told.push(`${a.mailbox} ${from}: ${text}`), { seq: 7, delivered: true }) })
    expect(m.tell('bo', 'check the backups', 'admin')).toEqual({ action: 'sent', seq: 7, delivered: true })
    expect(m.tell('bo', '  ')).toEqual({ action: 'nothing to say' })
    expect(told).toEqual(['bo admin: check the backups'])
  })
})

test('the manager bot applies the layout once ready, then only for an admin in that server', async () => {
  const registered = new Map<string, string[]>()
  const posts: string[] = []
  const wanted = Array.from({ length: 100 }, (_, i) => ({ name: `workshop-team-${i}` }))
  const roles = new Collection<string, { id: string; name: string }>()
  let reads = 0
  let canPost = true
  const guild = (id: string) => ({
    id,
    commands: { set: async (defs: ReturnType<typeof commands>) => registered.set(id, defs[0]!.options.map(s => s.name)) },
    roles: {
      fetch: async () => {
        expect(id).toBe('workshop')
        reads++
        return roles
      },
      create: async ({ name }: { name: string }) => {
        const role = { id: String(roles.size + 1), name, permissions: { bitfield: 0n }, colors: { primaryColor: 0 }, hoist: false, mentionable: false }
        roles.set(role.id, role)
        return role
      },
    },
    channels: { fetch: async () => new Collection() },
  })
  const client = Object.assign(new EventEmitter(), {
    login: async () => client.emit('clientReady'),
    guilds: { fetch: async (id: string) => guild(id) },
    channels: { fetch: async () => ({
      guildId: 'office', isDMBased: () => false, isSendable: () => true,
      send: async ({ content }: { content: string }) => {
        if (!canPost) throw new Error('Missing access')
        posts.push(content)
      },
    }) },
  })
  const bot = new ManagerBot({
    admins: ['admin1'], servers: ['office'], opsChannel: 'ops', token: 'test', ops: createManager(config, runner),
    serverLayout: { server: 'workshop', roles: wanted, channels: [], categories: [] },
  }, client as unknown as Client)
  const apply = (id: string, guildId: string | null = 'workshop') => {
    const { promise, resolve } = Promise.withResolvers<string>()
    client.emit('interactionCreate', {
      isChatInputCommand: () => true, commandName: 'wstack', guildId, user: { id }, options: { data: [{ name: 'apply' }] },
      deferReply: async ({ flags }: { flags: number }) => expect(flags).toBe(MessageFlags.Ephemeral),
      editReply: async ({ content }: { content: string }) => resolve(content),
    })
    return promise
  }
  expect(reads).toBe(0)
  await bot.start()
  expect(registered.get('workshop')).toEqual(['apply'])
  expect(registered.get('office')).not.toContain('apply')
  expect(posts.length).toBeGreaterThan(1)
  expect(posts.every(p => p.length <= 2000)).toBe(true)
  expect(posts.join('\n').split('\n')).toHaveLength(wanted.length)
  expect(roles.size).toBe(wanted.length)
  posts.length = 0
  expect(await apply('someone')).toContain('Only the admins')
  expect(await apply('admin1', 'office')).toContain('does not manage')
  expect(await apply('admin1', null)).toContain('does not manage')
  expect(reads).toBe(1)
  expect(await apply('admin1')).toContain('already matches')
  expect(posts).toEqual([])
  roles.first()!.name = 'renamed'
  expect(await apply('admin1')).toBe(posts[0]!)
  expect(posts).toHaveLength(1)
  expect(roles.size).toBe(wanted.length + 1)
  expect(roles.first()!.name).toBe('renamed')
  expect(roles.last()!.name).toBe(wanted[0]!.name)
  canPost = false
  roles.last()!.name = 'renamed-again'
  const report = await apply('admin1')
  expect(report).toContain('made role workshop-team-0')
  expect(report).toContain("couldn't post")
})

describe('the kubernetes runner', () => {
  test("reads an agent's log by its pod's name, with the pod's own token", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-'))
    writeFileSync(join(dir, 'token'), 'sa-token\n')
    writeFileSync(join(dir, 'ca.crt'), 'ca')
    const asked: string[] = []
    const fetcher = (async (url: string, init: RequestInit) => {
      asked.push(`${init.method} ${url.replace(/^https:\/\/[^/]+/, '')} ${(init.headers as Record<string, string>).authorization}`)
      return new Response('line 1\nline 2\n')
    }) as unknown as typeof fetch
    const r = kubernetesRunner('crew', fetcher, dir)
    expect(await r.logs!(agents[0]!, 100)).toBe('line 1\nline 2\n')
    expect(asked).toEqual(['GET /api/v1/namespaces/crew/pods/agent-ada-0/log?container=agent&tailLines=100 Bearer sa-token'])
  })
})

describe('bot ids from tokens', () => {
  // a bot token's first part is its bot's user id, in base64
  const token = (id: string) => `${Buffer.from(id).toString('base64').replace(/=+$/, '')}.GhWx9a.notasecret`

  test("a token's bot id; anything else is none", () => {
    expect(botIdOfToken(token('1581507967138799699'))).toBe('1581507967138799699')
    expect(botIdOfToken(` ${token('101234567890123456')}\n`)).toBe('101234567890123456')
    expect(botIdOfToken('nonsense')).toBeNull()
    expect(botIdOfToken('')).toBeNull()
  })

  test("an agent the chart gave no botId gets its token's; every mailbox learns its coworkers' bots", () => {
    const config = {
      agents: [
        { id: '101234567890123456', name: 'Ada', mailbox: 'ada' },
        { id: '', name: 'Dee', mailbox: 'dee' },
      ],
    } as ManagerConfig
    const mailboxes = [
      { id: 'ada', config: { token: token('101234567890123456'), agents: [] as string[] } },
      { id: 'dee', config: { token: token('104234567890123456'), agents: ['101234567890123456'] } },
    ]
    fillBotIds(config, mailboxes)
    expect(config.agents.map(a => a.id)).toEqual(['101234567890123456', '104234567890123456'])
    expect(mailboxes[0]!.config.agents).toEqual(['104234567890123456'])
    expect(mailboxes[1]!.config.agents).toEqual(['101234567890123456'])
  })
})

test("the programs with a channel, as the mailboxes know them: by the office bot's id, from its token", () => {
  const config = { postOffice: { dir: '/x', mailboxes: [], programs: [{ name: 'airlock', tokenFile: '/a', channel: '800' }, { name: 'schedule', tokenFile: '/s' }] } }
  const token = `${Buffer.from('123456789012345678').toString('base64')}.x.y`
  expect(postsOf(config, token)).toEqual([{ author: '123456789012345678', program: 'airlock', channel: '800' }])
  // no office bot: nobody posts for a program
  expect(postsOf(config, '')).toEqual([])
})
