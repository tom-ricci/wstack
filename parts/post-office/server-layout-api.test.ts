import { afterEach, expect, test } from 'bun:test'
import { ChannelType, Client, OverwriteType, PermissionFlagsBits } from 'discord.js'
import { ServerLayouts, type ServerLayout } from './server-layout.ts'

const view = String(PermissionFlagsBits.ViewChannel)
const send = String(PermissionFlagsBits.SendMessages)
const everyone = { id: '1', name: '@everyone', colors: { primary_color: 0 }, permissions: '0' }
const agents = { id: '2', name: 'agents', colors: { primary_color: 0x5865f2 }, permissions: view }
const reason = 'wstack: server layout'

const clients: Client[] = []
afterEach(async () => {
  for (const client of clients.splice(0)) await client.destroy()
})

// Exercise discord.js's real managers and bitfield conversion. Only the HTTP boundary is fake.
function office(layout: ServerLayout, replies: unknown[]) {
  const client = new Client({ intents: [] })
  clients.push(client)
  const roles = [everyone]
  const channels: object[] = []
  const writes: { request: string; body: unknown; reason?: string }[] = []
  const posts: string[][] = []
  client.rest.request = async ({ method, fullRoute, body, reason }) => {
    const request = `${method} ${fullRoute}`
    if (request === 'GET /guilds/1') return { id: '1', name: 'workshop', roles }
    if (request === 'GET /guilds/1/roles') return roles
    if (request === 'GET /guilds/1/channels') return channels
    writes.push({ request, body: JSON.parse(JSON.stringify(body ?? {})), reason })
    const answer = replies.shift()
    if (answer instanceof Error) throw answer
    return typeof answer === 'function' ? answer() : answer
  }
  const layouts = new ServerLayouts(layout, ['1'], client, async lines => { posts.push(lines) })
  return { roles, channels, writes, posts, apply: () => layouts.apply() }
}

test('creates a private category in one request, using the new role, then a forum under it', async () => {
  const rules = [
    { id: '1', type: OverwriteType.Role, allow: '0', deny: view },
    { id: '2', type: OverwriteType.Role, allow: view, deny: '0' },
  ]
  const category = { guild_id: '1', id: '3', name: 'office', type: ChannelType.GuildCategory, permission_overwrites: rules }
  const forum = {
    guild_id: '1', id: '4', name: 'to-do', type: ChannelType.GuildForum, parent_id: '3', permission_overwrites: rules,
    available_tags: [{ id: '5', name: 'Ready', moderated: false }],
  }
  const api = office({
    roles: [{ name: 'agents', color: '#5865f2', permissions: ['ViewChannel'] }],
    categories: [{
      name: 'office',
      permissions: [{ role: '@everyone', deny: ['ViewChannel'] }, { role: 'agents', allow: ['ViewChannel'] }],
      channels: [{ name: 'To Do', type: 'forum', tags: ['Ready'] }],
    }],
  }, [agents, category, forum])
  const lines = await api.apply()
  expect(lines).toHaveLength(3)
  expect(api.writes).toEqual([
    { request: 'POST /guilds/1/roles', reason, body: { name: 'agents', colors: agents.colors, permissions: view } },
    { request: 'POST /guilds/1/channels', reason, body: { name: 'office', type: category.type, permission_overwrites: rules } },
    {
      request: 'POST /guilds/1/channels', reason,
      body: { name: 'to-do', type: forum.type, parent_id: '3', available_tags: [expect.objectContaining({ name: 'Ready' })] },
    },
  ])

  // Discord now returns the created objects, including the inherited overwrites.
  api.roles.push(agents)
  api.channels.push(category, forum)
  expect(await api.apply()).toEqual([])
  expect(api.writes).toHaveLength(3)
  expect(api.posts).toEqual([lines])
})

test('edits only the declared fields and named role, preserving other roles, members and the omitted deny list', async () => {
  const builds = {
    guild_id: '1', id: '3', name: 'builds', type: ChannelType.GuildText,
    permission_overwrites: [
      { id: '2', type: OverwriteType.Role, allow: String(PermissionFlagsBits.AttachFiles), deny: send },
      { id: '6', type: OverwriteType.Role, allow: send, deny: '0' },
      { id: '7', type: OverwriteType.Member, allow: '0', deny: view },
    ],
  }
  const api = office({
    roles: [{ name: 'agents', permissions: [] }],
    channels: [{ name: 'builds', type: 'text', topic: 'Build logs', permissions: [{ role: 'agents', allow: ['ViewChannel'] }] }],
  }, [{ ...agents, permissions: '0' }, undefined, { ...builds, topic: 'Build logs' }])
  api.roles.push(agents)
  api.channels.push(builds)
  const lines = await api.apply()
  expect(lines).toHaveLength(3)
  expect(api.writes).toEqual([
    { request: 'PATCH /guilds/1/roles/2', reason, body: { permissions: '0' } },
    { request: 'PUT /channels/3/permissions/2', reason, body: { id: '2', type: OverwriteType.Role, allow: view, deny: send } },
    { request: 'PATCH /channels/3', reason, body: { topic: 'Build logs' } },
  ])
})

test('a refused role cannot leave a private channel open and does not stop unrelated creates', async () => {
  const api = office({
    roles: [{ name: 'agents' }],
    channels: [
      { name: 'restricted', type: 'text', permissions: [{ role: 'agents', deny: ['ViewChannel'] }] },
      { name: 'general', type: 'text' },
    ],
  }, [Object.assign(new Error('Missing Permissions'), { code: 50013 }), { guild_id: '1', id: '8', name: 'general', type: ChannelType.GuildText }])
  const lines = await api.apply()
  expect(api.writes.map(w => w.request)).toEqual(['POST /guilds/1/roles', 'POST /guilds/1/channels'])
  expect(api.writes[1]!.body).toMatchObject({ name: 'general' })
  expect(lines).toHaveLength(3)
  expect(lines[0]).toContain('agents')
  expect(lines[0]).toContain('Manage Roles')
  expect(lines[1]).toContain('restricted')
  expect(lines[2]).toContain('general')
  expect(api.posts).toEqual([lines])
})

test('a category overwrite for a new role that Discord synced to a child is applied only once', async () => {
  const category = { guild_id: '1', id: '3', name: 'office', type: ChannelType.GuildCategory }
  const child = { guild_id: '1', id: '4', name: 'builds', type: ChannelType.GuildText, parent_id: '3' }
  const api = office({
    roles: [{ name: 'agents' }],
    categories: [{
      name: 'office', permissions: [{ role: 'agents', allow: ['ViewChannel'] }],
      channels: [{ name: 'builds', type: 'text' }],
    }],
  }, [
    () => { api.roles.push(agents); return agents },
    () => {
      const rules = [{ id: '2', type: OverwriteType.Role, allow: view, deny: '0' }]
      for (const channel of api.channels) Object.assign(channel, { permission_overwrites: rules })
    },
  ])
  api.channels.push(category, child)
  const lines = await api.apply()
  expect(api.writes.map(w => w.request)).toEqual(['POST /guilds/1/roles', 'PUT /channels/3/permissions/2'])
  expect(lines).toHaveLength(2)
})

test('a rejected restriction holds back the topic and move, while other rooms still apply', async () => {
  const api = office({
    categories: [{ name: 'office', channels: [{
      name: 'builds', type: 'text', topic: 'Team only', permissions: [{ role: '@everyone', deny: ['ViewChannel'] }],
    }] }],
    channels: [{ name: 'general', type: 'text' }],
  }, [Object.assign(new Error('Missing Permissions'), { code: 50013 }), { guild_id: '1', id: '5', name: 'general', type: ChannelType.GuildText }])
  api.channels.push(
    { guild_id: '1', id: '3', name: 'office', type: ChannelType.GuildCategory },
    { guild_id: '1', id: '4', name: 'builds', type: ChannelType.GuildText },
  )
  const lines = await api.apply()
  expect(api.writes.map(w => w.request)).toEqual(['PUT /channels/4/permissions/1', 'POST /guilds/1/channels'])
  expect(lines[0]).toContain("can't edit #builds's permissions for @everyone")
  expect(lines[1]).toContain("permissions aren't ready")
  expect(lines[2]).toContain('made #general')
  expect(lines.join(' ')).not.toContain('Team only')
})

test('a failed category restriction blocks a new child even when the category already exists', async () => {
  const api = office({ categories: [{
    name: 'office', permissions: [{ role: '@everyone', deny: ['ViewChannel'] }],
    channels: [{ name: 'builds', type: 'text' }],
  }] }, [new Error('Missing access')])
  api.channels.push({ guild_id: '1', id: '3', name: 'office', type: ChannelType.GuildCategory })
  const lines = await api.apply()
  expect(api.writes.map(w => w.request)).toEqual(['PUT /channels/3/permissions/1'])
  expect(lines[1]).toContain("can't make #builds")
})

test('an explicit child rule is restored after Discord syncs a category change', async () => {
  const api = office({ categories: [{
    name: 'office', permissions: [{ role: '@everyone', deny: ['ViewChannel'] }],
    channels: [{ name: 'general', type: 'text', permissions: [{ role: '@everyone', allow: ['ViewChannel'] }] }],
  }] }, [() => {
    const permission_overwrites = [{ id: '1', type: OverwriteType.Role, allow: '0', deny: view }]
    for (const channel of api.channels) Object.assign(channel, { permission_overwrites })
  }, undefined])
  const initial = { guild_id: '1', permission_overwrites: [{ id: '1', type: OverwriteType.Role, allow: view, deny: '0' }] }
  api.channels.push(
    { ...initial, id: '3', name: 'office', type: ChannelType.GuildCategory },
    { ...initial, id: '4', name: 'general', type: ChannelType.GuildText, parent_id: '3' },
  )
  await api.apply()
  expect(api.writes.map(w => w.request)).toEqual(['PUT /channels/3/permissions/1', 'PUT /channels/4/permissions/1'])
  expect(api.writes[1]!.body).toMatchObject({ allow: view, deny: '0' })
})
