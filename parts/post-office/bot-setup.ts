/**
 * Setting up an agent's own Discord bot, with its own token, so adding an agent takes as few steps
 * in Discord's developer portal as Discord allows: make the app, copy its token.
 *
 * - `configure`, at every start: turns on the bot's privileged intents (message content, server
 *   members, presence), makes it install to servers only, with no install link, and turns Public
 *   Bot off. Discord documents only the intents for a bot's own token; the rest is tried, and the
 *   app read back, so what Discord would not change is said, with the switch in the portal.
 * - `brand`: its name, description, picture and banner, from the office bot's form.
 * - `inviteLink`: the link that adds it to a server with the office's permissions.
 *
 * The office bot (bot.ts) shows the admins a card for a bot that is in none of the office's servers
 * yet, and gives it the agents' role once it joins (manager.ts wires this up).
 */

import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

const API = 'https://discord.com/api/v10'

/** The privileged intents, as a bot in under 100 servers has them: what a bot's token may turn on. */
export const INTENTS = { presence: 1 << 13, members: 1 << 15, messageContent: 1 << 19 } as const
/** The same, for a bot in 100 or more servers (Discord turns those on after a review). */
const VERIFIED_INTENTS = { presence: 1 << 12, members: 1 << 14, messageContent: 1 << 18 } as const
const ALL_INTENTS = INTENTS.presence | INTENTS.members | INTENTS.messageContent

/** What the office lets an agent's bot do in a server: view, history, send, threads, embeds, files, reactions. */
export const PERMISSIONS = '309237763136'

/** The parts of the application object this reads. */
export type App = {
  id: string
  name?: string
  description?: string
  flags?: number
  bot_public?: boolean
  bot?: { id: string; username?: string }
  install_params?: unknown
  custom_install_url?: string | null
  integration_types_config?: Record<string, { oauth2_install_params?: unknown } | null>
}

export type BotUser = { id: string; username: string; avatar?: string | null; banner?: string | null }

/** The REST calls this needs, with the bot's own token. */
export class BotApi {
  constructor(
    private readonly token: string,
    private readonly api = API,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetcher(`${this.api}${path}`, {
      method,
      headers: { authorization: `Bot ${this.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // the mailboxes wait for this at start: Discord not answering must not keep them waiting
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${discordError(text)}`)
    return (text ? JSON.parse(text) : null) as T
  }

  app(): Promise<App> {
    return this.call('GET', '/applications/@me')
  }
  editApp(body: Record<string, unknown>): Promise<App> {
    return this.call('PATCH', '/applications/@me', body)
  }
  me(): Promise<BotUser> {
    return this.call('GET', '/users/@me')
  }
  editMe(body: Record<string, unknown>): Promise<BotUser> {
    return this.call('PATCH', '/users/@me', body)
  }
  /** The servers the bot is in. */
  async servers(): Promise<string[]> {
    return (await this.call<{ id: string }[]>('GET', '/users/@me/guilds')).map(g => g.id)
  }
}

/** Discord's error, short: its message and the first field it names. */
function discordError(text: string): string {
  try {
    const e = JSON.parse(text) as { message?: string; errors?: unknown }
    const field = e.errors ? firstError(e.errors) : null
    return [e.message, field].filter(Boolean).join(': ') || text.slice(0, 200)
  } catch {
    return text.slice(0, 200)
  }
}

function firstError(errors: unknown, path: string[] = []): string | null {
  if (!errors || typeof errors !== 'object') return null
  const e = errors as Record<string, unknown>
  if (Array.isArray(e._errors) && e._errors.length) {
    const m = (e._errors[0] as { message?: string }).message
    return `${path.join('.') || 'body'} ${m ?? ''}`.trim()
  }
  for (const [k, v] of Object.entries(e)) {
    const found = firstError(v, [...path, k])
    if (found) return found
  }
  return null
}

/** One thing the office wants of the bot's app, how to tell it is so, how to ask for it, and the switch in the portal. */
type Want = { what: string; done: (app: App) => boolean; change: Record<string, unknown>; portal: string }

const WANTS: Want[] = [
  {
    what: 'privileged intents (message content, server members, presence)',
    done: app => {
      const f = app.flags ?? 0
      return (Object.keys(INTENTS) as (keyof typeof INTENTS)[]).every(k => (f & INTENTS[k]) !== 0 || (f & VERIFIED_INTENTS[k]) !== 0)
    },
    // only these bits can be set this way; the rest of flags is Discord's to say
    change: { flags: ALL_INTENTS },
    portal: 'Bot → Privileged Gateway Intents: turn on all three',
  },
  {
    what: 'server install only',
    done: app => !!app.integration_types_config && Object.keys(app.integration_types_config).every(k => k === '0'),
    change: { integration_types_config: { '0': {} } },
    portal: 'Installation → Installation Contexts: only Guild Install',
  },
  {
    what: 'no install link',
    done: app => !app.custom_install_url && !app.install_params && !Object.values(app.integration_types_config ?? {}).some(c => c?.oauth2_install_params),
    change: { install_params: null, custom_install_url: null },
    portal: 'Installation → Install Link: None',
  },
  {
    what: 'Public Bot off',
    done: app => app.bot_public === false,
    change: { bot_public: false },
    portal: 'Bot → Public Bot: off',
  },
]

export type SetupReport = {
  /** The application's id, for the invite link. */
  appId: string
  /** The bot's user id. */
  botId: string
  botName: string
  /** Its app's description now. */
  description: string
  /** What was changed now. */
  changed: string[]
  /** What Discord would not change: the switch to flip by hand. */
  refused: { what: string; portal: string; error?: string }[]
}

/**
 * Sets the bot's app up as the office wants it, and says what it did. Each change is its own request,
 * so one Discord refuses leaves the others; the app is read back to tell.
 */
export async function configure(api: BotApi): Promise<SetupReport> {
  let app = await api.app()
  const changed: string[] = []
  const errors = new Map<string, string>()
  for (const want of WANTS) {
    if (want.done(app)) continue
    try {
      app = await api.editApp(want.change)
    } catch (e) {
      errors.set(want.what, e instanceof Error ? e.message : String(e))
      continue
    }
    if (want.done(app)) changed.push(want.what)
  }
  // what the edits answered may not be all: read it again
  if (changed.length || errors.size) app = await api.app()
  const refused = WANTS.filter(w => !w.done(app)).map(w => ({ what: w.what, portal: w.portal, ...(errors.has(w.what) ? { error: errors.get(w.what) } : {}) }))
  return {
    appId: app.id,
    botId: app.bot?.id ?? app.id,
    botName: app.bot?.username ?? app.name ?? '',
    description: app.description ?? '',
    changed: changed.filter(c => !refused.some(r => r.what === c)),
    refused,
  }
}

/** The link that adds the bot to a server with the office's permissions; to that server when one is given. */
export function inviteLink(appId: string, permissions = PERMISSIONS, server?: string): string {
  const params = new URLSearchParams({ client_id: appId, scope: 'bot', permissions })
  if (server) {
    params.set('guild_id', server)
    params.set('disable_guild_select', 'true')
  }
  return `https://discord.com/oauth2/authorize?${params}`
}

/** What the form gives: each left out stays as it is. Pictures as their bytes and type. */
export type Branding = {
  name?: string
  description?: string
  picture?: { bytes: Uint8Array; type: string }
  banner?: { bytes: Uint8Array; type: string }
}

function dataUri(file: { bytes: Uint8Array; type: string }): string {
  return `data:${file.type || 'image/png'};base64,${Buffer.from(file.bytes).toString('base64')}`
}

/**
 * Names and dresses the bot: its user's name, picture and banner, and its app's description and
 * icon (the same picture). Each part on its own, so a refused name (Discord allows two changes an
 * hour) leaves the rest. Says what it did and what failed.
 */
export async function brand(api: BotApi, branding: Branding): Promise<{ done: string[]; failed: string[] }> {
  const done: string[] = []
  const failed: string[] = []
  const attempt = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run()
      done.push(what)
    } catch (e) {
      failed.push(`${what}: ${e instanceof Error ? e.message : e}`)
    }
  }
  const name = branding.name?.trim()
  if (name) await attempt('name', () => api.editMe({ username: name }))
  if (branding.picture) {
    const picture = dataUri(branding.picture)
    await attempt('picture', () => api.editMe({ avatar: picture }))
    await attempt("app's icon", () => api.editApp({ icon: picture }))
  }
  if (branding.banner) await attempt('banner', () => api.editMe({ banner: dataUri(branding.banner!) }))
  if (branding.description !== undefined) await attempt('description', () => api.editApp({ description: branding.description!.trim() }))
  return { done, failed }
}

/** A setup report, said for people: what was changed, and what is left to do in the portal. */
export function describe(report: SetupReport): string {
  const lines: string[] = []
  if (report.changed.length) lines.push(`Set: ${report.changed.join(', ')}.`)
  if (report.refused.length) {
    lines.push('Discord would not let the office change these. Flip them in the developer portal (discord.com/developers/applications):')
    for (const r of report.refused) lines.push(`- ${r.what}: ${r.portal}${r.error ? ` (${r.error})` : ''}`)
  }
  if (!lines.length) lines.push('Its settings are as the office wants them.')
  return lines.join('\n')
}

/** What the office bot does for the setups: bot.ts's ManagerBot. */
export interface SetupChat {
  setupCard(id: string, name: string, text: string, invite?: string): Promise<void>
  tellAdmins(text: string): Promise<unknown>
  giveRole(server: string, user: string, role: string): Promise<'given' | 'had'>
}

export type SetupsOptions = {
  /** The agents' bots: the agent's id in the office, and its bot's token. */
  bots: { id: string; token: string }[]
  /** Where what the admins were already told is remembered. */
  dir: string
  /** The office's servers: a bot in none of them is new, and gets a card. */
  servers: string[]
  /** The server an invite link adds a bot to (else the first of servers). */
  server?: string
  /** The agents' role, given to each bot in the office's servers. */
  role?: string
  /** The permissions an invite link asks for. */
  permissions?: string
  api?: (token: string) => BotApi
  log?: (line: string) => void
}

/**
 * The office's agents' bots: set up at start (before their mailboxes connect, so the intents they
 * connect with are on), a card to the admins for each new one, and the agents' role once it joins.
 * Also what /wstack setup and the form for a bot's name and look do.
 */
export class BotSetups {
  private readonly apis = new Map<string, BotApi>()
  private readonly reports = new Map<string, SetupReport>()
  private chat: SetupChat | null = null
  private readonly file: string
  private readonly log: (line: string) => void

  constructor(private readonly options: SetupsOptions) {
    const api = options.api ?? (token => new BotApi(token))
    for (const b of options.bots) this.apis.set(b.id, api(b.token))
    this.file = join(options.dir, 'bot-setup.json')
    this.log = options.log ?? (() => {})
  }

  /** What the admins were told already, so a restart does not tell them again. */
  private told(): Set<string> {
    try {
      return existsSync(this.file) ? new Set(JSON.parse(readFileSync(this.file, 'utf8')) as string[]) : new Set()
    } catch {
      return new Set()
    }
  }

  /** True the first time for a key: then the admins are told. */
  private once(key: string): boolean {
    const told = this.told()
    if (told.has(key)) return false
    told.add(key)
    writeFileSync(this.file, JSON.stringify([...told], null, 2))
    return true
  }

  private invite(report: SetupReport): string {
    return inviteLink(report.appId, this.options.permissions, this.options.server ?? this.options.servers[0])
  }

  /** Sets up every bot. One Discord will not answer for is left as it is, and said. */
  async configureAll(): Promise<void> {
    await Promise.all(
      [...this.apis].map(async ([id, api]) => {
        try {
          const report = await configure(api)
          this.reports.set(id, report)
          const said = [...report.changed.map(c => `set ${c}`), ...report.refused.map(r => `could not set ${r.what}${r.error ? ` (${r.error})` : ''}`)]
          this.log(`${id}'s bot ${report.botName} (${report.botId}): ${said.join('; ') || 'as wanted'}`)
        } catch (e) {
          this.log(`${id}'s bot: could not set it up: ${e}`)
        }
      }),
    )
  }

  /**
   * With the office bot up: a card for each bot in none of the office's servers (once), what Discord
   * would not change for the others (once), and the agents' role for each that lacks it.
   */
  async attach(chat: SetupChat | null): Promise<void> {
    this.chat = chat
    if (!chat) return
    for (const [id, report] of this.reports) {
      let servers: string[]
      try {
        servers = await this.apis.get(id)!.servers()
      } catch (e) {
        this.log(`${id}'s bot: could not list its servers: ${e}`)
        continue
      }
      const office = this.options.servers.length ? servers.filter(s => this.options.servers.includes(s)) : servers
      if (office.length === 0) {
        if (this.once(`card:${report.botId}`)) await chat.setupCard(id, report.botName || id, describe(report), this.invite(report))
        continue
      }
      if (report.refused.length && this.once(`refused:${report.botId}:${report.refused.map(r => r.what).join(',')}`)) {
        await chat.tellAdmins(`**${report.botName || id}'s bot**\n${describe(report)}`)
      }
      for (const server of office) await this.giveRole(id, report, server, false)
    }
  }

  /** A bot was added to a server: the agents' role, and the admins are told. */
  async joined(id: string, server: string): Promise<void> {
    const report = this.reports.get(id)
    if (!report || !this.chat) return
    if (this.options.servers.length && !this.options.servers.includes(server)) return
    await this.giveRole(id, report, server, true)
  }

  private async giveRole(id: string, report: SetupReport, server: string, joined: boolean): Promise<void> {
    const name = report.botName || id
    const role = this.options.role
    if (!role) {
      if (joined) await this.chat?.tellAdmins(`${name} joined the server.`)
      return
    }
    try {
      const r = await this.chat!.giveRole(server, report.botId, role)
      this.log(`${id}'s bot: agents' role ${r} in ${server}`)
      if (joined || r === 'given') await this.chat?.tellAdmins(`${name} ${joined ? 'joined the server and ' : ''}${r === 'given' ? 'has' : 'already had'} the agents' role.`)
    } catch (e) {
      this.log(`${id}'s bot: could not give it the agents' role in ${server}: ${e}`)
      if (joined || this.once(`role:${report.botId}:${server}`)) {
        await this.chat?.tellAdmins(`${name}${joined ? ' joined the server, but' : ':'} the office bot could not give it the agents' role (${e instanceof Error ? e.message : e}). The office bot needs Manage Roles, and a role above the agents' role.`)
      }
    }
  }

  /** /wstack setup: sets the bot up again, and how it stands. */
  async setup(id: string): Promise<{ action: string; name?: string; text?: string; invite?: string }> {
    const api = this.apis.get(id)
    if (!api) return { action: `no agent ${id} here` }
    const report = await configure(api)
    this.reports.set(id, report)
    return { action: 'set up', name: report.botName || id, text: describe(report), invite: this.invite(report) }
  }

  /** What the form for a bot's name and look starts from. */
  branding(id: string): { name: string; description: string } | null {
    const report = this.reports.get(id)
    if (report) return { name: report.botName, description: report.description }
    return this.apis.has(id) ? { name: '', description: '' } : null
  }

  /** The form, sent. A name left as it is is not sent again (Discord allows two changes an hour). */
  async brand(id: string, branding: Branding): Promise<{ action: string }> {
    const api = this.apis.get(id)
    if (!api) return { action: `no agent ${id} here` }
    const report = this.reports.get(id)
    const wanted: Branding = { ...branding }
    if (report && wanted.name?.trim() === report.botName) delete wanted.name
    if (report && wanted.description?.trim() === report.description) delete wanted.description
    const r = await brand(api, wanted)
    if (report) {
      if (r.done.includes('name')) report.botName = wanted.name!.trim()
      if (r.done.includes('description')) report.description = wanted.description!.trim()
    }
    const lines = [r.done.length ? `Set its ${r.done.join(', ')}.` : 'Nothing to change.', ...r.failed.map(f => `Could not set its ${f}`)]
    return { action: lines.join('\n') }
  }
}
