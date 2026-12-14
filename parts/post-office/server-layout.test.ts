import { expect, test } from 'bun:test'
import { PermissionFlagsBits as flags, type Client } from 'discord.js'
import { describe, plan, ServerLayouts, type Server, type ServerLayout } from './server-layout.ts'

const view = flags.ViewChannel
const send = flags.SendMessages
const team = { id: '2', name: 'team' }
const empty: Server = { id: '1', roles: [], channels: [] }
type Place = Server['channels'][number]
function place(id: string, name: string, fields: Partial<Place> = {}): Place {
  return { id, name, type: 'text', parentId: null, overwrites: new Map(), ...fields }
}

test('missing roles come before categories, then channels, even when a room was renamed or has the wrong type', () => {
  const server = { ...empty, channels: [place('2', 'ci'), place('3', 'builds', { type: 'forum' })] }
  const changes = plan({
    roles: [{ name: 'team', permissions: ['SendMessages', 'ViewChannel'] }],
    categories: [
      { name: 'Office', channels: [{ name: 'Builds', type: 'text' }] },
      { name: 'Other' },
    ],
    channels: [{ name: 'To Do', type: 'forum' }],
  }, server)
  expect(changes.map(describe)).toEqual(['made role team', 'made category Office', 'made category Other', 'made #builds', 'made #to-do'])
  expect(changes[0]).toMatchObject({ fields: { permissions: send | view } })
  expect(changes[3]).toMatchObject({ kind: 'create', parent: { name: 'Office' } })
  expect(server.channels.map(c => c.name)).toEqual(['ci', 'builds'])
})

test('a matching layout ignores omitted fields and extra objects', () => {
  const server = {
    ...empty,
    roles: [{ ...team, permissions: send, colors: { primaryColor: 0xabcdef }, hoist: true, mentionable: true }],
    channels: [place('3', 'build-logs', { topic: 'Keep me' }), place('4', 'unmanaged')],
  }
  expect(plan({ roles: [{ name: 'team', color: '#ABCdef' }], channels: [{ name: '  Build  Logs ', type: 'text' }] }, server)).toEqual([])
  expect(plan({
    roles: [{ name: 'team', color: '#000000', hoist: false, mentionable: false, permissions: [] }],
  }, server)).toEqual([{
    kind: 'role', ...team, fields: { colors: { primaryColor: 0 }, hoist: false, mentionable: false, permissions: 0n },
  }])
})

test('duplicate names use the oldest id even when the snowflakes round to the same number', () => {
  const id = '9007199254740992'
  const newer = '9007199254740993'
  const server = {
    ...empty, roles: [{ ...team, id: newer }, { ...team, id }],
    channels: [place('100', 'announcements'), place('99', 'announcements')],
  }
  const changes = plan({
    roles: [{ name: 'team', hoist: true }],
    channels: [{ name: 'announcements', type: 'text', permissions: [{ role: 'team', allow: ['ViewChannel'] }] }],
  }, server)
  expect(changes.filter(c => c.kind === 'duplicate').map(c => c.id)).toEqual([id, '99'])
  expect(changes.find(c => c.kind === 'role')).toMatchObject({ id })
  expect(changes.find(c => c.kind === 'overwrite')).toMatchObject({ id: '99', role: { id } })
  expect(server.roles[0]!.id).toBe(newer)
})

test('moving a channel back or out touches only its parent and any specified fields', () => {
  const changes = plan({
    categories: [{ name: 'Office', channels: [{ name: 'builds', type: 'text' }] }],
    channels: [{ name: 'general', type: 'text', topic: '' }, { name: 'logs', type: 'text', topic: '' }],
  }, { ...empty, channels: [
    place('3', 'Office', { type: 'category' }), place('4', 'builds', { parentId: '9', topic: 'Keep' }),
    place('5', 'general', { parentId: '3', topic: 'Clear' }), place('6', 'logs', { topic: null }),
  ] })
  expect(changes).toEqual([
    { kind: 'edit', type: 'text', name: 'builds', id: '4', fields: {}, parent: { name: 'Office', id: '3' } },
    { kind: 'edit', type: 'text', name: 'general', id: '5', fields: { topic: '' }, parent: null },
  ])
})

test('only a missing tag is appended, keeping existing ids, order, emoji and moderation', () => {
  const tags = [{ name: 'Later', id: '4' }, { name: 'Done', id: '5', moderated: true, emoji: { name: '✅', id: null } }]
  const server = { ...empty, channels: [place('3', 'tasks', { type: 'forum', tags })] }
  const layout: ServerLayout = { channels: [{ name: 'Tasks', type: 'forum', tags: ['Done', 'Ready'] }] }
  const [change] = plan(layout, server)
  expect(change).toMatchObject({ kind: 'edit', fields: { availableTags: [...tags, { name: 'Ready' }] } })
  expect(tags).toHaveLength(2)
  tags.push({ name: 'Ready', id: '6' })
  expect(plan(layout, server)).toEqual([])
})

test('a child inherits category rules unless it gives its own list, including an empty list', () => {
  const changes = plan({ categories: [{
    name: 'office', permissions: [{ role: '@everyone', deny: ['ViewChannel'] }],
    channels: [
      { name: 'inherited', type: 'text' }, { name: 'exception', type: 'text', permissions: [] },
      { name: 'own', type: 'text', permissions: [{ role: 'team', allow: ['SendMessages'] }] },
    ],
  }] }, { ...empty, roles: [team], channels: [
    place('3', 'office', { type: 'category' }),
    ...['inherited', 'exception', 'own'].map((name, i) => place(String(4 + i), name, { parentId: '3' })),
  ] })
  expect(changes).toHaveLength(3)
  expect(changes[0]).toMatchObject({ kind: 'overwrite', id: '3', role: { id: '1' }, options: { ViewChannel: false } })
  expect(changes[1]).toMatchObject({ kind: 'overwrite', id: '4', role: { id: '1' }, options: { ViewChannel: false } })
  expect(changes[2]).toMatchObject({ kind: 'overwrite', id: '6', role: team, options: { SendMessages: true } })
})

test('overwrites clear named sides, move bits across sides and ignore unrelated roles and unknown bits', () => {
  const overwrites = new Map([
    ['2', { allow: send | (1n << 60n), deny: view | flags.AttachFiles }],
    ['3', { allow: view, deny: 0n }],
  ])
  const server = { ...empty, roles: [team], channels: [place('4', 'builds', { overwrites })] }
  function change(allow: ('ViewChannel' | 'SendMessages')[]) {
    return plan({ channels: [{ name: 'builds', type: 'text', permissions: [{ role: 'team', allow }] }] }, server)
  }
  expect(change(['ViewChannel'])).toEqual([{
    kind: 'overwrite', name: 'builds', type: 'text', id: '4', role: team, options: { ViewChannel: true, SendMessages: null },
  }])
  expect(change([])[0]).toMatchObject({ options: { SendMessages: null } })
  expect(change(['SendMessages'])).toEqual([])
})

test('contradictory chart entries fail before any changes can be made', () => {
  const room = { type: 'text', name: 'Build Logs' } as const
  expect(() => plan({ channels: [room], categories: [{ name: 'office', channels: [{ ...room, name: 'build-logs' }] }] }, empty)).toThrow(/twice/)
  expect(() => plan({ roles: [team, team] }, empty)).toThrow(/twice/)
  expect(() => plan({ channels: [{ ...room, permissions: [{ role: 'team', allow: ['ViewChannel'], deny: ['ViewChannel'] }] }] }, empty)).toThrow(/both/)
  expect(() => plan({ categories: [{ name: 'office', permissions: [{ role: 'team', allow: [] }, { role: 'team', deny: [] }] }] }, empty)).toThrow(/twice/)
})

test('overlapping applies share one run, then an unchanged duplicate is quiet', async () => {
  let reads = 0
  const posts: string[][] = []
  const client = { guilds: { fetch: async (id: string) => {
    reads++
    return {
      id, channels: { fetch: async () => new Map() },
      roles: { fetch: async () => [team, { ...team, id: '3' }].map(r => ({ ...r, permissions: { bitfield: 0n } })) },
    }
  } } }
  const layouts = new ServerLayouts({ roles: [{ name: 'team' }] }, ['1', '5'], client as unknown as Client, async lines => { posts.push(lines) })
  expect(layouts.server).toBe('1')
  const first = layouts.apply()
  expect(layouts.apply()).toBe(first)
  expect(await first).toEqual(['server: found more than one role team, using the oldest (2)'])
  expect(reads).toBe(1)
  expect(await layouts.apply()).toEqual([])
  expect(reads).toBe(2)
  expect(posts).toHaveLength(1)
})
