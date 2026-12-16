/**
 * Make the office's server match the chart. Names identify things, so a rename outside the
 * chart leaves the old thing alone. There is deliberately no operation for deletion or ordering.
 */
import {
  ChannelType, OverwriteType, PermissionFlagsBits,
  type Client, type Guild, type GuildForumTagData, type NonThreadGuildBasedChannel, type PermissionOverwriteOptions,
} from 'discord.js'

type Permission = keyof typeof PermissionFlagsBits
type Rule = { role: string; allow?: Permission[]; deny?: Permission[] }
type Channel = { name: string; type: 'text' | 'forum'; topic?: string; tags?: string[]; permissions?: Rule[] }
type Category = { name: string; permissions?: Rule[]; channels?: Channel[] }

export type ServerLayout = {
  server?: string
  roles?: { name: string; color?: string; hoist?: boolean; mentionable?: boolean; permissions?: Permission[] }[]
  categories?: Category[]
  channels?: Channel[]
}

const types = { text: ChannelType.GuildText, forum: ChannelType.GuildForum, category: ChannelType.GuildCategory } as const
type Kind = keyof typeof types
type RoleFields = { colors?: { primaryColor: number }; hoist?: boolean; mentionable?: boolean; permissions?: bigint }
type ChannelFields = { topic?: string; availableTags?: GuildForumTagData[] }
type Overwrite = { allow: bigint; deny: bigint }
type Existing = { id: string; name: string }
type Place = Existing & {
  type: Kind
  parentId: string | null
  topic?: string | null
  tags?: GuildForumTagData[]
  overwrites: Map<string, Overwrite>
}
export type Server = {
  id: string
  roles: (Existing & RoleFields)[]
  channels: Place[]
}

// An id left open in the plan will come from a create earlier in the same apply.
type Ref = { name: string; id?: string }
type Target = { name: string; type: Kind }
export type Change =
  | { kind: 'duplicate'; label: string; id: string }
  | { kind: 'role'; name: string; id?: string; fields: RoleFields }
  | (Target & { kind: 'create'; fields: ChannelFields; parent?: Ref; permissions?: (Overwrite & { role: Ref })[] })
  | (Target & { kind: 'edit'; id: string; fields: ChannelFields; parent?: Ref | null })
  | (Target & { kind: 'overwrite'; id: string; role: Ref; options: PermissionOverwriteOptions })

function bits(names: Permission[]): bigint {
  let mask = 0n
  for (const name of names) {
    if (!Object.hasOwn(PermissionFlagsBits, name)) throw new Error(`unknown permission ${name}`)
    mask |= PermissionFlagsBits[name]
  }
  return mask
}

function channelName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '-')
}

function label({ type, name }: Target): string {
  return type === 'category' ? `category ${name}` : `#${name}`
}

// Discord's edit accepts a per-bit patch. null returns a bit to neutral. An omitted side of
// the overwrite stays as it was, except that a bit cannot be both allowed and denied.
function patch(old: Overwrite, want: Overwrite): PermissionOverwriteOptions {
  const options: PermissionOverwriteOptions = {}
  const changed = (old.allow ^ want.allow) | (old.deny ^ want.deny)
  for (const name of Object.keys(PermissionFlagsBits) as Permission[]) {
    const bit = PermissionFlagsBits[name]
    if (changed & bit) options[name] = want.allow & bit ? true : want.deny & bit ? false : null
  }
  return options
}

/** Compare one snapshot without touching Discord. Reject contradictions before the first write. */
export function plan(layout: ServerLayout, server: Server): Change[] {
  const changes: Change[] = []
  const declared = new Set<string>()
  function claim(key: string) {
    if (declared.has(key)) throw new Error(`the chart lists ${key} twice`)
    declared.add(key)
  }
  function oldest<T extends Existing>(what: string, matches: T[]): T | undefined {
    const first = matches.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1)[0]
    if (first && matches.length > 1) changes.push({ kind: 'duplicate', label: what, id: first.id })
    return first
  }

  // A rule can name a role that is already on the server, even if the chart doesn't manage it.
  const roles = new Map<string, Server['roles'][number] | undefined>()
  function role(name: string) {
    if (!roles.has(name)) {
      roles.set(name, name === '@everyone'
        ? server.roles.find(r => r.id === server.id)
        : oldest(`role ${name}`, server.roles.filter(r => r.name === name && r.id !== server.id)))
    }
    return roles.get(name)
  }
  for (const spec of layout.roles ?? []) {
    const { name, color, hoist, mentionable, permissions } = spec
    claim(`role ${name}`)
    const old = role(name)
    const fields: RoleFields = {}
    if (color !== undefined) {
      const primaryColor = parseInt(color.slice(1), 16)
      if (primaryColor !== old?.colors?.primaryColor) fields.colors = { primaryColor }
    }
    if (hoist !== undefined && hoist !== old?.hoist) fields.hoist = hoist
    if (mentionable !== undefined && mentionable !== old?.mentionable) fields.mentionable = mentionable
    if (permissions !== undefined) {
      const mask = bits(permissions)
      if (mask !== old?.permissions) fields.permissions = mask
    }
    if (!old || Object.keys(fields).length) changes.push({ kind: 'role', name, id: old?.id, fields })
  }

  function place(spec: Channel | Category, parent?: Ref, inherited?: Rule[]): Ref {
    const type = 'type' in spec ? spec.type : 'category'
    const name = type === 'category' ? spec.name : channelName(spec.name)
    const target: Target = { type, name }
    const what = `${type} ${name}`
    claim(what)
    const old = oldest(what, server.channels.filter(c =>
      c.type === type && (type === 'category' ? c.name : channelName(c.name)) === name))
    const fields: ChannelFields = {}
    if ('topic' in spec && spec.topic !== undefined && spec.topic !== (old ? old.topic ?? '' : undefined)) fields.topic = spec.topic
    if ('tags' in spec && spec.tags) {
      const tags = old?.tags ?? []
      const missing = spec.tags.filter(tag => !tags.some(t => t.name === tag))
      // Sending only the chart's names would discard existing tag ids, emoji and moderation.
      if (missing.length) fields.availableTags = [...tags, ...missing.map(name => ({ name }))]
    }

    const overwrites: (Overwrite & { role: Ref })[] = []
    const edits: Change[] = []
    const seen = new Set<string>()
    for (const rule of spec.permissions ?? inherited ?? []) {
      if (seen.has(rule.role)) throw new Error(`the chart lists role ${rule.role} twice for ${what}`)
      seen.add(rule.role)
      const id = rule.role === '@everyone' ? server.id : role(rule.role)?.id
      const ref = { name: rule.role, id }
      const before = (id && old?.overwrites.get(id)) || { allow: 0n, deny: 0n }
      const allow = bits(rule.allow ?? [])
      const deny = bits(rule.deny ?? [])
      if (allow & deny) throw new Error(`${what} both allows and denies the same permission for ${rule.role}`)
      const want = {
        allow: rule.allow ? allow : before.allow & ~deny,
        deny: rule.deny ? deny : before.deny & ~allow,
      }
      if (!old) overwrites.push({ role: ref, ...want })
      else {
        const options = patch(before, want)
        if (!id || Object.keys(options).length) edits.push({ kind: 'overwrite', ...target, id: old.id, role: ref, options })
      }
    }
    if (!old) {
      changes.push({ kind: 'create', ...target, fields, parent, permissions: spec.permissions ? overwrites : undefined })
    } else {
      // Set the restrictions before posting a topic or moving a room.
      changes.push(...edits)
      const move = type !== 'category' && (parent ? old.parentId !== parent.id : old.parentId !== null)
      if (move || Object.keys(fields).length) {
        changes.push({ kind: 'edit', ...target, id: old.id, fields, ...(move ? { parent: parent ?? null } : {}) })
      }
    }
    return { name, id: old?.id }
  }

  const parents = (layout.categories ?? []).map(category => ({ category, ref: place(category) }))
  for (const { category, ref } of parents) {
    for (const channel of category.channels ?? []) place(channel, ref, category.permissions)
  }
  for (const channel of layout.channels ?? []) place(channel)
  return changes
}

const reason = 'wstack: server layout'

function fields(names: string[]): string {
  return names.map(key => key === 'colors' ? 'color' : key === 'availableTags' ? 'tags' : key).join(', ')
}

/** One line per operation, with no topic text or permission values in the report. */
export function describe(change: Change): string {
  switch (change.kind) {
    case 'duplicate': return `found more than one ${change.label}, using the oldest (${change.id})`
    case 'role': return change.id ? `set role ${change.name}'s ${fields(Object.keys(change.fields))} back` : `made role ${change.name}`
    case 'create': return `made ${label(change)}`
    case 'edit': {
      const keys = Object.keys(change.fields)
      if (change.parent !== undefined) keys.push('category')
      return `set ${label(change)}'s ${fields(keys)} back`
    }
    case 'overwrite': return `set ${label(change)}'s permissions for ${change.role.name} back`
  }
}

function problem(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/[\r\n]+/g, ' ').slice(0, 300)
  return 'Discord did not answer'
}

type Channels = ReadonlyMap<string, NonThreadGuildBasedChannel | null>
function places(channels: Channels): Place[] {
  const result: Place[] = []
  for (const channel of channels.values()) {
    if (!channel) continue
    const type = (Object.keys(types) as Kind[]).find(k => types[k] === channel.type)
    if (!type) continue
    const overwrites = new Map<string, Overwrite>()
    for (const o of channel.permissionOverwrites.cache.values()) {
      if (o.type === OverwriteType.Role) overwrites.set(o.id, { allow: o.allow.bitfield, deny: o.deny.bitfield })
    }
    result.push({
      id: channel.id, name: channel.name, type, parentId: channel.parentId, overwrites,
      topic: 'topic' in channel ? channel.topic : undefined,
      tags: channel.type === ChannelType.GuildForum ? channel.availableTags : undefined,
    })
  }
  return result
}

function child(change: Change): boolean {
  return change.kind !== 'role' && change.kind !== 'duplicate' && change.type !== 'category'
}

/** Apply in dependency order. A refused change doesn't prevent unrelated work. */
async function apply(layout: ServerLayout, guild: Guild, said: Set<string>, lines: string[]): Promise<void> {
  const [roles, fetched] = await Promise.all([guild.roles.fetch(), guild.channels.fetch()])
  let channels: Channels = fetched
  const server: Server = {
    id: guild.id,
    roles: [...roles.values()].map(r => ({
      id: r.id, name: r.name, colors: r.colors, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions.bitfield,
    })),
    channels: places(channels),
  }
  const changes = plan(layout, server)
  const madeRoles = new Map<string, string>()
  const madeCategories = new Map<string, string>()
  const failedOverwrites = new Set<string>()
  function role(ref: Ref): string {
    const id = ref.id ?? madeRoles.get(ref.name)
    if (!id) throw new Error(`role ${ref.name} is missing`)
    return id
  }
  function parent(ref: Ref): string {
    const id = ref.id ?? madeCategories.get(ref.name)
    if (!id || failedOverwrites.has(id)) throw new Error(`category ${ref.name} isn't ready`)
    return id
  }

  async function run(change: Change) {
    const text = describe(change)
    if (change.kind === 'duplicate') {
      if (!said.has(text)) lines.push(text)
      said.add(text)
      return
    }
    try {
      switch (change.kind) {
        case 'role': {
          if (change.id) await guild.roles.edit(change.id, { ...change.fields, reason })
          else {
            const created = await guild.roles.create({ name: change.name, ...change.fields, reason })
            madeRoles.set(change.name, created.id)
            server.roles.push({ id: created.id, name: change.name })
          }
          break
        }
        case 'create': {
          // Send the restrictions in the create itself. Never open a private room first and
          // try to close it afterwards. With no own rules, Discord syncs it to its category.
          const created = await guild.channels.create({
            name: change.name, type: types[change.type], ...change.fields, reason,
            parent: change.parent && parent(change.parent),
            permissionOverwrites: change.permissions?.map(o => ({
              id: role(o.role), type: OverwriteType.Role, allow: o.allow, deny: o.deny,
            })),
          })
          if (change.type === 'category') madeCategories.set(change.name, created.id)
          break
        }
        case 'edit':
        case 'overwrite': {
          const channel = channels.get(change.id)
          if (!channel) throw new Error('channel is missing')
          if (change.kind === 'edit') {
            if (failedOverwrites.has(change.id)) throw new Error("the channel's permissions aren't ready")
            await channel.edit({
              ...change.fields, reason,
              ...(change.parent !== undefined ? { parent: change.parent && parent(change.parent), lockPermissions: false } : {}),
            })
          } else {
            await channel.permissionOverwrites.edit(role(change.role), change.options, { type: OverwriteType.Role, reason })
          }
          break
        }
      }
      lines.push(text)
    } catch (e) {
      if (change.kind === 'overwrite') failedOverwrites.add(change.id)
      const what = change.kind === 'role' ? `role ${change.name}` : label(change)
      const making = change.kind === 'create' || (change.kind === 'role' && !change.id)
      const hint = change.kind === 'role' ? ' Check Manage Roles and move the office bot above that role.'
        : change.kind === 'overwrite' ? ' Check Manage Roles.' : ' Check Manage Channels and Manage Roles.'
      const denied = (e as { code?: number })?.code === 50013
      const action = change.kind === 'overwrite' ? `edit ${what}'s permissions for ${change.role.name}` : `${making ? 'make' : 'edit'} ${what}`
      lines.push(`can't ${action}: ${problem(e)}${denied ? hint : ''}`)
    }
  }

  for (const change of changes) if (!child(change)) await run(change)
  // Editing a category can change its synced children too. Diff their fresh overwrites so
  // we don't miss an explicit exception or report an inherited fix twice.
  let children = changes.filter(child)
  if (changes.some(c => c.kind === 'overwrite' && c.type === 'category')) {
    channels = await guild.channels.fetch()
    children = plan(layout, { ...server, channels: places(channels) }).filter(child)
  }
  for (const change of children) await run(change)
}

/** The manager's startup and /wstack apply share a run if they overlap. */
export class ServerLayouts {
  readonly server: string | undefined
  private readonly said = new Set<string>()
  private running?: Promise<string[]>

  constructor(
    private readonly layout: ServerLayout,
    servers: string[],
    private readonly client: Client,
    private readonly report: (lines: string[]) => Promise<void>,
  ) {
    this.server = layout.server || servers[0]
  }

  apply(): Promise<string[]> {
    return this.running ??= this.run().finally(() => { this.running = undefined })
  }

  private async run(): Promise<string[]> {
    const messages: string[] = []
    try {
      if (!this.server) throw new Error('set serverLayout.server or the first of servers')
      const guild = await this.client.guilds.fetch(this.server)
      await apply(this.layout, guild, this.said, messages)
    } catch (e) {
      messages.push(`can't apply the layout: ${problem(e)}`)
    }
    const lines = messages.map(m => `server: ${m.replace(/[\r\n]+/g, ' ')}`)
    if (lines.length) {
      try {
        await this.report(lines)
      } catch (e) {
        lines.push(`server: couldn't post the full report to ops: ${problem(e)}`)
        console.error(lines.join('\n'))
      }
    }
    return lines
  }
}
