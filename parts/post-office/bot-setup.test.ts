import { afterEach, beforeEach, describe as group, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BotApi, BotSetups, INTENTS, brand, configure, describe, inviteLink, type App, type SetupChat } from './bot-setup.ts'

/** Discord's REST API for one bot, as far as setting it up goes. `refuse`: fields it answers 400 to. */
function fakeDiscord(app: App, options: { refuse?: string[]; ignore?: string[]; servers?: string[] } = {}) {
  const user = { id: app.bot?.id ?? 'b1', username: app.bot?.username ?? 'bot', avatar: null as string | null, banner: null as string | null }
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname.replace(/^\/api/, '')
      if (request.headers.get('authorization') !== 'Bot t0k') return Response.json({ message: '401: Unauthorized' }, { status: 401 })
      const body = request.method === 'PATCH' ? ((await request.json()) as Record<string, unknown>) : undefined
      calls.push({ method: request.method, path, ...(body ? { body } : {}) })
      if (path === '/applications/@me' && request.method === 'GET') return Response.json(app)
      if (path === '/users/@me' && request.method === 'GET') return Response.json(user)
      if (path === '/users/@me/guilds') return Response.json((options.servers ?? []).map(id => ({ id })))
      if (request.method === 'PATCH') {
        const refused = Object.keys(body!).find(k => options.refuse?.includes(k))
        if (refused) return Response.json({ message: 'Invalid Form Body', errors: { [refused]: { _errors: [{ message: 'not allowed' }] } } }, { status: 400 })
        for (const [k, v] of Object.entries(body!)) {
          if (options.ignore?.includes(k)) continue
          if (path === '/users/@me') (user as Record<string, unknown>)[k] = v
          else if (k === 'flags') app.flags = (app.flags ?? 0) | (v as number)
          else if (v === null) delete (app as Record<string, unknown>)[k]
          else (app as Record<string, unknown>)[k] = v
        }
        return Response.json(path === '/users/@me' ? user : app)
      }
      return new Response('not found', { status: 404 })
    },
  })
  return { api: new BotApi('t0k', `http://localhost:${server.port}/api`), app, user, calls, stop: () => server.stop(true) }
}

/** An app as Discord makes it: Public Bot on, the Discord provided link, no privileged intents. */
const fresh = (): App => ({
  id: 'a1',
  description: '',
  flags: 0,
  bot_public: true,
  bot: { id: 'b1', username: 'Agent H' },
  integration_types_config: { '0': { oauth2_install_params: { scopes: ['bot'], permissions: '0' } }, '1': { oauth2_install_params: { scopes: ['applications.commands'], permissions: '0' } } },
  install_params: { scopes: ['bot'], permissions: '0' },
})

let stops: (() => void)[] = []
afterEach(() => {
  for (const s of stops) s()
  stops = []
})
const discord = (...a: Parameters<typeof fakeDiscord>) => {
  const d = fakeDiscord(...a)
  stops.push(d.stop)
  return d
}

group('configure', () => {
  test('a new app: every intent on, server install only, no install link, Public Bot off', async () => {
    const d = discord(fresh())
    const report = await configure(d.api)
    expect(report).toEqual({
      appId: 'a1',
      botId: 'b1',
      botName: 'Agent H',
      description: '',
      changed: ['privileged intents (message content, server members, presence)', 'server install only', 'no install link', 'Public Bot off'],
      refused: [],
    })
    expect(d.app.flags).toBe(INTENTS.presence | INTENTS.members | INTENTS.messageContent)
    expect(d.app.bot_public).toBe(false)
    expect(d.app.integration_types_config).toEqual({ '0': {} })
    expect(d.app.install_params).toBeUndefined()
    // the link goes before Public Bot: Discord won't make an app with a provided link private
    const patches = d.calls.filter(c => c.method === 'PATCH').map(c => Object.keys(c.body!).join(','))
    expect(patches).toEqual(['flags', 'integration_types_config', 'install_params,custom_install_url', 'bot_public'])
  })

  test('an app set up already is left alone', async () => {
    const d = discord({ ...fresh(), flags: INTENTS.presence | INTENTS.members | INTENTS.messageContent, bot_public: false, integration_types_config: { '0': {} }, install_params: undefined })
    const report = await configure(d.api)
    expect(report.changed).toEqual([])
    expect(report.refused).toEqual([])
    expect(d.calls.filter(c => c.method === 'PATCH')).toEqual([])
    expect(describe(report)).toBe('Its settings are as the office wants them.')
  })

  test("the intents of a bot in 100 servers count: Discord's review turned them on", async () => {
    const d = discord({ ...fresh(), flags: (1 << 12) | (1 << 14) | (1 << 18) })
    expect((await configure(d.api)).changed).not.toContain('privileged intents (message content, server members, presence)')
  })

  test("what Discord refuses, or takes without doing, is said with the portal's switch; the rest is done", async () => {
    const d = discord(fresh(), { refuse: ['bot_public'], ignore: ['install_params'] })
    const report = await configure(d.api)
    expect(report.changed).toEqual(['privileged intents (message content, server members, presence)', 'server install only'])
    expect(report.refused).toEqual([
      { what: 'no install link', portal: 'Installation → Install Link: None' },
      { what: 'Public Bot off', portal: 'Bot → Public Bot: off', error: 'PATCH /applications/@me: 400 Invalid Form Body: bot_public not allowed' },
    ])
    const said = describe(report)
    expect(said).toContain('Set: privileged intents')
    expect(said).toContain('- Public Bot off: Bot → Public Bot: off (PATCH /applications/@me: 400 Invalid Form Body: bot_public not allowed)')
    expect(said).toContain('discord.com/developers/applications')
  })

  test('a bad token is an error', async () => {
    const d = discord(fresh())
    await expect(configure(new BotApi('nope', (d.api as any).api))).rejects.toThrow('401')
  })
})

test('the invite link: the bot scope, the permissions, and the server when there is one', () => {
  expect(inviteLink('a1')).toBe('https://discord.com/oauth2/authorize?client_id=a1&scope=bot&permissions=309237763136')
  const link = new URL(inviteLink('a1', '8', '900'))
  expect(Object.fromEntries(link.searchParams)).toEqual({ client_id: 'a1', scope: 'bot', permissions: '8', guild_id: '900', disable_guild_select: 'true' })
})

test("brand: the name, picture and banner on the bot's user, the description and icon on its app; a refusal leaves the rest", async () => {
  const d = discord(fresh(), { refuse: ['username'] })
  const r = await brand(d.api, {
    name: ' Horse ',
    description: 'Trades horses. ',
    picture: { bytes: new Uint8Array([1, 2, 3]), type: 'image/png' },
    banner: { bytes: new Uint8Array([4]), type: 'image/jpeg' },
  })
  expect(r.done).toEqual(['picture', "app's icon", 'banner', 'description'])
  expect(r.failed).toEqual(['name: PATCH /users/@me: 400 Invalid Form Body: username not allowed'])
  expect(d.user.avatar).toBe('data:image/png;base64,AQID')
  expect(d.user.banner).toBe('data:image/jpeg;base64,BA==')
  expect((d.app as any).icon).toBe('data:image/png;base64,AQID')
  expect(d.app.description).toBe('Trades horses.')
})

group('BotSetups', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bot-setup-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function chat() {
    const said: string[] = []
    const cards: { id: string; name: string; text: string; invite?: string }[] = []
    const roles: string[] = []
    let refuseRoles = false
    const c: SetupChat & { said: string[]; cards: typeof cards; roles: string[]; refuseRoles(): void } = {
      said,
      cards,
      roles,
      refuseRoles: () => void (refuseRoles = true),
      async setupCard(id, name, text, invite) {
        cards.push({ id, name, text, ...(invite ? { invite } : {}) })
      },
      async tellAdmins(text) {
        said.push(text)
      },
      async giveRole(server, user, role) {
        if (refuseRoles) throw new Error('Missing Permissions')
        if (roles.includes(`${server}/${user}/${role}`)) return 'had'
        roles.push(`${server}/${user}/${role}`)
        return 'given'
      },
    }
    return c
  }

  const setups = (d: ReturnType<typeof fakeDiscord>, extra: Partial<ConstructorParameters<typeof BotSetups>[0]> = {}) =>
    new BotSetups({ bots: [{ id: 'agent-h', token: 't0k' }], dir, servers: ['900'], role: '55', api: () => d.api, ...extra })

  test('a bot in none of the servers: one card, with the invite link to the office', async () => {
    const d = discord(fresh(), { servers: [] })
    const c = chat()
    await setups(d).configureAll()
    let s = setups(d)
    await s.configureAll()
    await s.attach(c)
    expect(c.cards).toHaveLength(1)
    expect(c.cards[0]!.id).toBe('agent-h')
    expect(c.cards[0]!.name).toBe('Agent H')
    expect(c.cards[0]!.invite).toBe(inviteLink('a1', undefined, '900'))
    // a restart doesn't send it again
    s = setups(d)
    await s.configureAll()
    await s.attach(c)
    expect(c.cards).toHaveLength(1)
  })

  test('once it joins: the agents\' role, and the admins are told', async () => {
    const d = discord(fresh(), { servers: [] })
    const c = chat()
    const s = setups(d)
    await s.configureAll()
    await s.attach(c)
    await s.joined('agent-h', '901') // not the office's
    expect(c.roles).toEqual([])
    await s.joined('agent-h', '900')
    expect(c.roles).toEqual(['900/b1/55'])
    expect(c.said).toEqual(["Agent H joined the server and has the agents' role."])
  })

  test('a bot already in: the role if it lacks it, said once when the office bot may not give it', async () => {
    const d = discord(fresh(), { servers: ['900'] })
    const c = chat()
    let s = setups(d)
    await s.configureAll()
    await s.attach(c)
    expect(c.cards).toEqual([])
    expect(c.roles).toEqual(['900/b1/55'])
    expect(c.said).toEqual(["Agent H has the agents' role."])
    c.said.length = 0
    c.refuseRoles()
    for (let i = 0; i < 2; i++) {
      s = setups(d)
      await s.configureAll()
      await s.attach(c)
    }
    expect(c.said).toHaveLength(1)
    expect(c.said[0]).toContain('needs Manage Roles')
  })

  test('the form: starts from the name and description, sends only what changed', async () => {
    const d = discord({ ...fresh(), description: 'Old.' })
    const s = setups(d)
    await s.configureAll()
    expect(s.branding('agent-h')).toEqual({ name: 'Agent H', description: 'Old.' })
    expect(s.branding('nobody')).toBeNull()
    expect(await s.brand('agent-h', { name: 'Agent H', description: 'New.' })).toEqual({ action: 'Set its description.' })
    expect(d.calls.some(c => c.path === '/users/@me' && c.method === 'PATCH')).toBe(false)
    expect(await s.brand('agent-h', { name: 'Horse', description: 'New.' })).toEqual({ action: 'Set its name.' })
    expect(s.branding('agent-h')).toEqual({ name: 'Horse', description: 'New.' })
    expect(await s.brand('agent-h', { name: 'Horse', description: 'New.' })).toEqual({ action: 'Nothing to change.' })
  })

  test('/wstack setup: set up again, how it stands, its invite link', async () => {
    const d = discord(fresh(), { refuse: ['bot_public'] })
    const s = setups(d)
    const r = await s.setup('agent-h')
    expect(r.name).toBe('Agent H')
    expect(r.invite).toBe(inviteLink('a1', undefined, '900'))
    expect(r.text).toContain('Public Bot off')
    expect((await s.setup('nobody')).action).toBe('no agent nobody here')
  })

  test("a bot Discord won't answer for is logged, and the others go on", async () => {
    const d = discord(fresh())
    const lines: string[] = []
    const s = new BotSetups({ bots: [{ id: 'bad', token: 'nope' }, { id: 'agent-h', token: 't0k' }], dir, servers: ['900'], api: t => new BotApi(t, (d.api as any).api), log: l => lines.push(l) })
    await s.configureAll()
    expect(lines.find(l => l.startsWith('bad'))).toContain('401')
    expect(lines.find(l => l.startsWith('agent-h'))).toContain('set privileged intents')
  })
})
