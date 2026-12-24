/**
 * The office bot (wstack): the manager's own Discord bot, a plain program, not an agent. It works
 * when the agents, or Claude itself, do not, and its levers cannot be reached by talking a model
 * into them.
 *
 * - One slash command for the admins, /wstack, answered only to whoever used it (ephemeral),
 *   checked here and logged in the ops channel: status, restart, fresh, stop, start, logs, login,
 *   pair and signing-keys. The chart can also enable setup and apply.
 * - Notices in the ops channel when an agent may need an admin (a turn failed, a link has been down
 *   a while), with buttons for what can be done: Restart, Fresh start.
 * - The one way programs ask people anything (people.ts): their cards, with buttons and a Review
 *   form, and what admins DM it, passed on to the programs that take it.
 *
 * What it does is in `respond`, `press`, `form` and `submit`, which take plain values, so tests drive
 * them without Discord; ManagerBot only wires them to a discord.js client.
 */

import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, Client, ContainerBuilder, EmbedBuilder, FileUploadBuilder, GatewayIntentBits, LabelBuilder,
  MessageFlags, ModalBuilder, Partials, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type Interaction, type Message, type ModalSubmitInteraction,
} from 'discord.js'
import { chunk, MESSAGE_LIMIT } from '@wstack/common/format.ts'
import type { AgentStatus, Pairing } from './manager.ts'
import type { Branding } from './bot-setup.ts'
import { ServerLayouts, type ServerLayout } from './server-layout.ts'
import type { Button, Card, CardRef, OfficeChat, People, Where } from './people.ts'

/** What the bot can have done: the manager's own operations. */
export interface Ops {
  agents(): { id: string; name: string }[]
  restart(name: string): Promise<{ action: string }>
  fresh(name: string, reason?: string): Promise<{ action: string }>
  stop(name: string): Promise<{ action: string }>
  start(name: string): Promise<{ action: string }>
  stopAll(): Promise<{ action: string; stopped: string[] }>
  startAllAgain(): Promise<void>
  status(): Promise<AgentStatus[]>
  logs(name: string, lines?: number): Promise<{ action: string; name?: string; text?: string }>
  login(name: string): Promise<{ action: string; name?: string; url?: string; code?: string }>
  loginCode(name: string, code: string): Promise<{ action: string; ok?: boolean; message?: string; pairing?: Pairing }>
  signingKeys(): Promise<{ id: string; name: string; key: string | null; error?: string }[]>
  /** A code that pairs a device with a Codex agent's Remote Control. */
  pairDevice(name: string): Promise<{ action: string; name?: string } & Pairing>
  /** A link that opens an agent's desktop, for an hour. */
  desktop(name: string): Promise<{ action: string; name?: string; url?: string; expiresAt?: number }>
  /** An agent's own Discord bot (bot-setup.ts), when the office sets them up: set it up again, and say how it stands. */
  setup?(name: string): Promise<{ action: string; name?: string; text?: string; invite?: string }>
  /** What the form for a bot's name and look starts from: its name and description now. Null: no such bot. */
  branding?(name: string): { name: string; description: string } | null
  /** Names and dresses an agent's bot from that form. */
  brand?(name: string, branding: Branding): Promise<{ action: string }>
}

export type BotDeps = {
  ops: Ops
  admins: string[]
  layout?: Pick<ServerLayouts, 'apply'>
}

/** What the admin is shown (only they see it), and a line for the ops channel. */
export type Answer = {
  reply: string
  log?: string
  /** A file to go with the reply: a log, the signing keys. */
  file?: { name: string; text: string }
  /** Buttons under the reply: [custom id, label]. */
  buttons?: [string, string][]
  /** Link buttons under the reply: [label, url]. */
  links?: [string, string][]
}

/** A form the bot opens for a button: what it asks for, and where the answer goes. */
export type Form = { id: string; title: string; label: string; description?: string; value?: string; short?: boolean }

const NOT_ADMIN = 'Only the admins can use these commands.'

/** A sign-in that worked: the restart it needs, and a Codex agent's pairing code for Remote Control. */
function signedIn(agent: string, r: { message?: string; pairing?: Pairing }): string {
  const done = `${agent} is signed in (${r.message}). Its session uses the new login once it starts again: \`/wstack restart agent:${agent}\`.`
  return r.pairing ? `${done}\n\n${pairingText(agent, agent, r.pairing)}` : done
}

/** A pairing code for Remote Control, as the admin is shown it (or why there's none yet). */
export function pairingText(agent: string, name: string, p: Pairing): string {
  if (!p.code) return `Remote Control: no pairing code yet (${p.error ?? p.off ?? 'none given'}). Once ${name} has started again, \`/wstack pair agent:${agent}\` makes one.`
  const until = p.expiresAt ? ` It works until <t:${Math.floor(p.expiresAt / 1000)}:t>.` : ''
  return (
    `To control ${name} from your phone, enter this pairing code in the ChatGPT app: **${p.code}**.${until} ` +
    `It shows there as "${p.device || name}". The pairing lasts; \`/wstack pair agent:${agent}\` makes a code for another device.`
  )
}
/** Lines of log /wstack logs gives when not told. */
const LOG_LINES = 100

/**
 * The one command, as Discord registers it. The chart enables setup and apply separately, and desktop
 * names the agents whose desktop can be opened.
 */
export function commands(agents: { id: string; name: string }[], setup = false, apply = false, desktops: string[] = []) {
  const agent = (all: boolean, some = agents) => ({
    type: 3, // string
    name: 'agent',
    description: all ? 'Which agent, or all of them' : 'Which agent',
    required: true,
    choices: [...some.map(a => ({ name: a.name, value: a.id })), ...(all ? [{ name: 'all', value: 'all' }] : [])].slice(0, 25),
  })
  const sub = (name: string, description: string, options: object[] = []) => ({ type: 1, name, description, options })
  return [
    {
      name: 'wstack',
      description: 'The office: its agents, their logs and their logins (admins only)',
      options: [
        sub('status', 'What every agent is doing'),
        sub('restart', 'Restart an agent: it finishes its turn and hands off first', [agent(false)]),
        sub('fresh', 'Start an agent afresh, with a new conversation', [agent(false), { type: 3, name: 'reason', description: 'Why (the agent is told)', required: false }]),
        sub('stop', 'Stop an agent (or all) until started again', [agent(true)]),
        sub('start', 'Start a stopped agent (or all) again', [agent(true)]),
        sub('logs', "An agent's last log lines, as a file", [agent(false), { type: 4, name: 'lines', description: `How many (${LOG_LINES} if not said)`, required: false, min_value: 1, max_value: 5000 }]),
        sub('login', "Sign an agent's Claude Code in: a link, then the code its page shows", [agent(false)]),
        sub('pair', "Pair another device with a Codex agent's Remote Control (login pairs the first)", [agent(false)]),
        sub('signing-keys', "Every agent's public key for signing commits"),
        ...(desktops.length ? [sub('desktop', "Open an agent's desktop, to watch it or to sign it in to a site", [agent(false, agents.filter(a => desktops.includes(a.id)))])] : []),
        ...(setup ? [sub('setup', "An agent's own bot: its settings, its name and look, its invite link", [agent(false)])] : []),
        ...(apply ? [sub('apply', "Apply the chart's roles, categories and channels to this server")] : []),
      ],
    },
  ]
}

function ago(at: number, now: number): string {
  const s = Math.round((now - at) / 1000)
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`
}

/** One line per agent, for /wstack status. */
export function statusLines(status: AgentStatus[], now = Date.now()): string {
  return (
    status
      .map(a => {
        const d = a.mailbox
        const parts = [
          a.running ? 'running' : 'stopped',
          ...(d ? [d.linked ? 'linked' : 'link down', ...(d.parked ? ['parked'] : []), `session ${d.session ?? 'unknown'}`, `${d.open} open`] : []),
          ...(a.lastReport ? [`last report: ${a.lastReport.event} ${ago(a.lastReport.at, now)}`] : []),
          ...(a.loginExpiresAt ? [`login ${a.loginExpiresAt > now ? 'runs' : 'ran'} out <t:${Math.floor(a.loginExpiresAt / 1000)}:R>`] : []),
          ...(a.freshStarts ? [`${a.freshStarts} fresh start${a.freshStarts === 1 ? '' : 's'} this hour`] : []),
        ]
        return `**${a.name}**: ${parts.join(', ')}`
      })
      .join('\n') || 'No agents.'
  )
}

/** A /wstack subcommand from userId. */
export async function respond(deps: BotDeps, userId: string, userName: string, command: string, options: Record<string, string>, now = Date.now()): Promise<Answer> {
  if (!deps.admins.includes(userId)) return { reply: NOT_ADMIN }
  const target = options.agent ?? ''
  try {
    switch (command) {
      case 'status':
        return { reply: statusLines(await deps.ops.status(), now) }
      case 'restart': {
        const r = await deps.ops.restart(target)
        return { reply: `${target}: ${r.action}`, log: `${userName} restarted ${target}: ${r.action}` }
      }
      case 'fresh': {
        const r = await deps.ops.fresh(target, options.reason ? `${userName}: ${options.reason}` : `${userName} asked for a fresh start`)
        return { reply: `${target}: ${r.action}`, log: `${userName} started ${target} afresh${options.reason ? ` (${options.reason})` : ''}: ${r.action}` }
      }
      case 'stop': {
        if (target === 'all') {
          const r = await deps.ops.stopAll()
          return { reply: `${r.action}: ${r.stopped.join(', ') || 'none'}`, log: `${userName} stopped every agent` }
        }
        const r = await deps.ops.stop(target)
        return { reply: `${target}: ${r.action}`, log: `${userName} stopped ${target}: ${r.action}` }
      }
      case 'start': {
        if (target === 'all') {
          await deps.ops.startAllAgain()
          return { reply: 'started every agent', log: `${userName} started every agent` }
        }
        const r = await deps.ops.start(target)
        return { reply: `${target}: ${r.action}`, log: `${userName} started ${target}: ${r.action}` }
      }
      case 'logs': {
        const lines = Number(options.lines ?? LOG_LINES) || LOG_LINES
        const r = await deps.ops.logs(target, lines)
        if (r.text === undefined) return { reply: `${target}: ${r.action}` }
        if (!r.text.trim()) return { reply: `${r.name}'s log is empty.` }
        return {
          reply: `The last ${lines} lines of ${r.name}'s log:`,
          file: { name: `${target}.log`, text: r.text },
          log: `${userName} read ${r.name}'s log`,
        }
      }
      case 'login': {
        const r = await deps.ops.login(target)
        if (!r.url) return { reply: `${target}: ${r.action}` }
        // Codex: the code is typed on the page, and nothing comes back
        if (r.code) {
          return {
            reply:
              `Open this link and sign in with the ChatGPT account ${r.name} should use:\n${r.url}\n\n` +
              `Then enter this code there: **${r.code}** (it expires in fifteen minutes). Press **Done** once you have.`,
            buttons: [[`login-done:${target}`, 'Done']],
            log: `${userName} started a sign-in for ${r.name}`,
          }
        }
        return {
          reply:
            `Open this link and sign in with the account ${r.name} should use:\n${r.url}\n\n` +
            'The page then shows a code: press **Enter code** and paste it. The sign-in waits ten minutes for it.',
          buttons: [[`login-code:${target}`, 'Enter code']],
          log: `${userName} started a sign-in for ${r.name}`,
        }
      }
      case 'pair': {
        const r = await deps.ops.pairDevice(target)
        if (!r.code) return { reply: `${target}: ${r.action}` }
        return { reply: pairingText(target, r.name ?? target, r), log: `${userName} asked for a code to pair a device with ${r.name}'s Remote Control` }
      }
      case 'desktop': {
        const r = await deps.ops.desktop(target)
        if (!r.url) return { reply: `${target}: ${r.action}` }
        const until = r.expiresAt ? ` until <t:${Math.floor(r.expiresAt / 1000)}:t>` : ''
        return {
          reply:
            `This link is yours alone, and opens ${r.name}'s desktop${until}, with its mouse and keyboard. ` +
            `If the page closes or stops, open the same link again. What you type goes to the page, not to ${r.name}, but it can use whatever you sign in to.`,
          links: [[`Open ${r.name}'s desktop`.slice(0, 80), r.url]],
          log: `${userName} opened ${r.name}'s desktop`,
        }
      }
      case 'signing-keys': {
        const keys = await deps.ops.signingKeys()
        const lines = keys.map(k => `**${k.name}** (${k.id}): ${k.key ? `\`${k.key}\`` : k.error ? `not asked: ${k.error}` : 'no key yet (it is made on the first start)'}`)
        const text = lines.join('\n') || 'No agents.'
        const file = keys.filter(k => k.key).map(k => `${k.id} ${k.key}`).join('\n')
        return {
          reply: text.length <= 1900 ? text : `${keys.filter(k => k.key).length} keys, in the file.`,
          ...(file ? { file: { name: 'signing-keys.txt', text: file + '\n' } } : {}),
        }
      }
      case 'setup': {
        if (!deps.ops.setup) return { reply: 'This office does not set up its agents\' bots (the chart\'s botSetup).' }
        const r = await deps.ops.setup(target)
        if (r.text === undefined) return { reply: `${target}: ${r.action}` }
        return setupAnswer(target, r.name ?? target, r.text, r.invite)
      }
      case 'apply': {
        if (!deps.layout) return { reply: 'The chart does not manage this server (serverLayout).' }
        const lines = await deps.layout.apply()
        if (!lines.length) return { reply: 'The server already matches the chart.' }
        const text = lines.join('\n')
        return text.length <= MESSAGE_LIMIT ? { reply: text } : { reply: 'The full report is in the file.', file: { name: 'server-layout.txt', text } }
      }
      default:
        return { reply: `no command ${command}` }
    }
  } catch (e) {
    return { reply: `${target ? `${target}: ` : ''}could not: ${e instanceof Error ? e.message : e}` }
  }
}

/** How an agent's bot stands, with a button for its name and look, and its invite link. */
export function setupAnswer(id: string, name: string, text: string, invite?: string): Answer {
  return {
    reply: `**${name}'s bot**\n${text}`,
    buttons: [[`setup-brand:${id}`, 'Name and look']],
    ...(invite ? { links: [['Invite it', invite]] } : {}),
  }
}

/** The form for a bot's name and look. Null: not an admin, or no such bot. */
export function brandingForm(deps: BotDeps, userId: string, customId: string): { id: string; agent: string; name: string; description: string } | null {
  if (!deps.admins.includes(userId)) return null
  const m = /^setup-brand:(.+)$/.exec(customId)
  const now = m && deps.ops.branding?.(m[1]!)
  return now ? { id: customId, agent: m[1]!, ...now } : null
}

/** The form for a bot's name and look: each field may be left as it is. */
export function brandingModal(branding: { id: string; agent: string; name: string; description: string }): ModalBuilder {
  const text = (id: string, label: string, value: string, style: TextInputStyle, max: number) => {
    const input = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(false).setMaxLength(max)
    if (value) input.setValue(value.slice(0, max))
    return new LabelBuilder().setLabel(label).setTextInputComponent(input)
  }
  const picture = (id: string, label: string, description: string) =>
    new LabelBuilder()
      .setLabel(label)
      .setDescription(description)
      .setFileUploadComponent(new FileUploadBuilder().setCustomId(id).setRequired(false).setMinValues(0).setMaxValues(1).setFileTypes('image'))
  return new ModalBuilder()
    .setCustomId(branding.id)
    .setTitle(`${branding.name || branding.agent}'s bot`.slice(0, 45))
    .addLabelComponents(
      text('name', 'Name', branding.name, TextInputStyle.Short, 32),
      text('description', 'Description', branding.description, TextInputStyle.Paragraph, 400),
      picture('picture', 'Profile picture', 'Square, PNG, JPEG or GIF. Leave empty to keep it.'),
      picture('banner', 'Banner', 'About 680×240. Leave empty to keep it.'),
    )
}

/** A button on a notice: "restart:<agent>", "fresh:<agent>" or "login:<agent>". */
export async function press(deps: BotDeps, userId: string, userName: string, customId: string): Promise<Answer> {
  if (!deps.admins.includes(userId)) return { reply: NOT_ADMIN }
  const [action, ...rest] = customId.split(':')
  const name = rest.join(':')
  if (action === 'restart') return respond(deps, userId, userName, 'restart', { agent: name })
  if (action === 'fresh') return respond(deps, userId, userName, 'fresh', { agent: name })
  if (action === 'login') return respond(deps, userId, userName, 'login', { agent: name })
  if (action === 'desktop-open') return respond(deps, userId, userName, 'desktop', { agent: name })
  if (action === 'login-done') {
    const r = await deps.ops.loginCode(name, '')
    if (r.ok) return { reply: signedIn(name, r), buttons: [[`restart:${name}`, 'Restart']], log: `${userName} signed ${name} in` }
    return { reply: `${name}: ${r.message ?? r.action}`, ...(/try again/.test(r.message ?? '') ? { buttons: [[`login-done:${name}`, 'Done']] } : {}) }
  }
  return { reply: 'That button no longer does anything.' }
}

/**
 * The form a button opens, decided at once (Discord wants it within three seconds): the code for a
 * sign-in, or a card's Review. Null: the button opens none.
 */
export function form(deps: BotDeps, userId: string, customId: string, people?: Pick<People, 'review'> | null): Form | null {
  if (!deps.admins.includes(userId)) return null
  const login = /^login-code:(.+)$/.exec(customId)
  if (login) return { id: customId, title: `Sign ${login[1]} in`.slice(0, 45), label: 'The code from the sign-in page', short: true }
  const review = /^ask-review:(.+)$/.exec(customId)
  const r = review && people?.review(review[1]!)
  if (r) {
    return {
      id: customId,
      title: (r.title ?? 'Review').slice(0, 45),
      label: (r.field ?? 'Edit it if you like, then send').slice(0, 45),
      ...(r.text ? { value: r.text } : {}),
    }
  }
  return null
}

/** A sent form: the code for a sign-in. (A card's Review goes to People.) */
export async function submit(deps: BotDeps, userId: string, userName: string, customId: string, text: string): Promise<Answer> {
  if (!deps.admins.includes(userId)) return { reply: NOT_ADMIN }
  const login = /^login-code:(.+)$/.exec(customId)
  if (!login) return { reply: 'That form no longer does anything.' }
  const target = login[1]!
  try {
    const r = await deps.ops.loginCode(target, text.trim())
    if (r.ok) {
      return {
        reply: signedIn(target, r),
        buttons: [[`restart:${target}`, 'Restart']],
        log: `${userName} signed ${target} in`,
      }
    }
    return { reply: `${target}: ${r.message ?? r.action}` }
  } catch (e) {
    return { reply: `${target}: could not: ${e instanceof Error ? e.message : e}` }
  }
}

/** The buttons for a notice's actions. */
export function buttons(name: string, actions: ('restart' | 'fresh')[]) {
  if (actions.length === 0) return []
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...actions.map(a =>
        new ButtonBuilder()
          .setCustomId(`${a}:${name}`)
          .setLabel(a === 'restart' ? 'Restart' : 'Fresh start')
          .setStyle(a === 'restart' ? ButtonStyle.Primary : ButtonStyle.Danger),
      ),
    ),
  ]
}

/** An answer's buttons and links, five to a row (Discord takes five rows). */
export function answerButtons(answer: Pick<Answer, 'buttons' | 'links'>) {
  const shown = [
    ...(answer.buttons ?? []).map(([id, label]) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(ButtonStyle.Primary)),
    ...(answer.links ?? []).map(([label, url]) => new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url)),
  ]
  const rows: ActionRowBuilder<ButtonBuilder>[] = []
  for (let i = 0; i < Math.min(shown.length, 25); i += 5) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...shown.slice(i, i + 5)))
  return rows
}

const STYLES = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger }
const COLORS = { open: 0x5865f2, answered: 0x57f287, withdrawn: 0x99aab5 }

/** What a card's picture is called in its message. */
const PICTURE = 'picture.png'

/** A card, as a Discord message: an embed, and its buttons while it is open (links always). */
export function cardMessage(card: Card, picture = false) {
  const embed = new EmbedBuilder()
    .setTitle(card.title.slice(0, 256))
    .setColor(COLORS[card.status])
    .setFooter({ text: card.id })
  const description = [card.body, card.outcome].filter(Boolean).join('\n\n')
  if (description) embed.setDescription(description.slice(0, 4096))
  if (picture) embed.setImage(`attachment://${PICTURE}`)
  const shown: ButtonBuilder[] = []
  for (const b of card.buttons as Button[]) {
    if ('url' in b) shown.push(new ButtonBuilder().setLabel(b.label).setStyle(ButtonStyle.Link).setURL(b.url))
    else if (card.status !== 'open') continue
    else if ('desktop' in b) shown.push(new ButtonBuilder().setCustomId(`desktop-open:${b.desktop}`).setLabel(b.label).setStyle(ButtonStyle.Primary))
    else shown.push(new ButtonBuilder().setCustomId(`ask:${card.id}:${b.id}`).setLabel(b.label).setStyle(STYLES[b.style ?? 'secondary']))
  }
  if (card.review && card.status === 'open') {
    shown.push(new ButtonBuilder().setCustomId(`ask-review:${card.id}`).setLabel(card.review.label ?? 'Review').setStyle(STYLES[card.review.style ?? 'primary']))
  }
  return {
    embeds: [embed],
    components: shown.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...shown)] : [],
    allowedMentions: { parse: [] as [] },
  }
}

export type BotOptions = Omit<BotDeps, 'layout'> & {
  token: string
  serverLayout?: ServerLayout
  /**
   * The servers to register the command in (it shows at once there; a global one takes an hour).
   * The servers of the ops and announcements channels get it too (commandServers).
   */
  servers: string[]
  /** Where notices and the log of what admins did go. */
  opsChannel?: string
  /** Where patch notes for people go (announce.ts). */
  announcements?: string
  /** The agents whose desktop an admin can open (/wstack desktop), by id. */
  desktops?: string[]
  /** Programs asking people (people.ts): their cards and the admins' DMs go through this bot. */
  people?: People
  log?: (line: string) => void
}

/** A program's post: one message, since each would be routed on its own. One too long has its whole text in a file. */
export function programMessage(text: string): { content: string; files?: { attachment: Buffer; name: string }[] } {
  if (text.length <= 2000) return { content: text }
  const note = '\n\n(cut short here: the whole message is in the attached file, message.md)'
  return { content: text.slice(0, 2000 - note.length) + note, files: [{ attachment: Buffer.from(text), name: 'message.md' }] }
}

/**
 * Where /wstack is registered: the servers named, and the server of each channel the bot posts in
 * (the ops channel, the announcements), so an office that listens by channel, naming no servers,
 * still has the command where its admins are. A channel that can't be fetched is skipped.
 */
export async function commandServers(
  servers: string[],
  channels: (string | undefined)[],
  serverOf: (channel: string) => Promise<string | null>,
  log: (line: string) => void = () => {},
): Promise<string[]> {
  const out = new Set(servers)
  for (const channel of channels) {
    if (!channel) continue
    try {
      const server = await serverOf(channel)
      if (server) out.add(server)
    } catch (e) {
      log(`could not find the server of channel ${channel}: ${e}`)
    }
  }
  return [...out]
}

export class ManagerBot implements OfficeChat {
  private readonly layout?: ServerLayouts
  private ready = false

  constructor(
    private readonly options: BotOptions,
    // DMs come with their text without the privileged message content intent
    private readonly client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages], partials: [Partials.Channel] }),
  ) {
    if (options.serverLayout) {
      this.layout = new ServerLayouts(options.serverLayout, options.servers, client, async lines => {
        for (const message of chunk(lines.join('\n'))) {
          if (!await this.post(message)) throw new Error('check bot.opsChannel and its permissions')
        }
      })
    }
    this.client.on('interactionCreate', i => void this.onInteraction(i).catch(e => this.log(`interaction failed: ${e}`)))
    this.client.on('messageCreate', m => void this.onMessage(m).catch(e => this.log(`a DM failed: ${e}`)))
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  async start(): Promise<void> {
    const ready = new Promise<void>(resolve => this.client.once('clientReady', () => resolve()))
    await this.client.login(this.options.token)
    await ready
    this.ready = true
    const servers = await commandServers(this.options.servers, [this.options.opsChannel, this.options.announcements], async id => {
      const channel = await this.client.channels.fetch(id)
      return channel && !channel.isDMBased() ? channel.guildId : null
    }, line => this.log(line))
    const targets = new Set(servers)
    if (this.layout?.server) targets.add(this.layout.server)
    for (const server of targets) {
      try {
        const guild = await this.client.guilds.fetch(server)
        const defs = commands(this.options.ops.agents(), !!this.options.ops.setup, server === this.layout?.server, this.options.desktops)
        // Naming a server only for its layout doesn't enable the other commands there.
        if (!servers.includes(server)) defs[0]!.options = defs[0]!.options.filter(s => s.name === 'apply')
        // set replaces the whole list: the old /status, /restart... go
        await guild.commands.set(defs)
      } catch (e) {
        this.log(`could not register the commands in ${server}: ${e}`)
      }
    }
    this.options.people?.attach(this)
    this.log(`ready as ${this.client.user?.tag}, /wstack in ${targets.size} server(s)`)
    await this.layout?.apply()
  }

  async stop(): Promise<void> {
    this.options.people?.attach(null)
    await this.client.destroy()
  }

  /** Posts to the ops channel: a notice (with buttons for its actions) or a line of the log. */
  async post(text: string, actions: { name: string; actions: ('restart' | 'fresh')[] } | null = null): Promise<boolean> {
    if (!this.ready || !this.options.opsChannel) return false
    try {
      const channel = await this.client.channels.fetch(this.options.opsChannel)
      if (!channel?.isSendable()) throw new Error(`can't send to channel ${this.options.opsChannel}`)
      await channel.send({ content: text.slice(0, 2000), allowedMentions: { parse: [] }, components: actions ? buttons(actions.name, actions.actions) : [] })
      return true
    } catch (e) {
      this.log(`could not post to the ops channel: ${e}`)
      return false
    }
  }

  /** Posts patch notes to the announcements channel, in as many messages as it takes. False when it could not. */
  async announce(text: string): Promise<boolean> {
    if (!this.ready || !this.options.announcements) return false
    try {
      const channel = await this.client.channels.fetch(this.options.announcements)
      if (!channel?.isSendable()) {
        this.log(`the announcements channel ${this.options.announcements} can't be posted in`)
        return false
      }
      // links stay links, without a preview card each; nobody is pinged
      for (const content of chunk(text)) await channel.send({ content, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds })
      return true
    } catch (e) {
      this.log(`could not post the patch notes: ${e}`)
      return false
    }
  }

  // OfficeChat: what programs asking people need of the bot

  private async channelFor(where: Where) {
    if ('user' in where) return (await this.client.users.fetch(where.user)).createDM()
    const channel = await this.client.channels.fetch(where.channel)
    if (!channel?.isSendable()) throw new Error(`channel ${where.channel} can't be posted in`)
    return channel
  }

  async postCard(to: Where, card: Card, picture?: Uint8Array): Promise<CardRef> {
    const channel = await this.channelFor(to)
    const message = await channel.send({
      ...cardMessage(card, Boolean(picture)),
      ...(picture ? { files: [new AttachmentBuilder(Buffer.from(picture), { name: PICTURE })] } : {}),
    })
    return { channel: message.channelId, message: message.id }
  }

  async editCard(ref: CardRef, card: Card): Promise<void> {
    const channel = await this.client.channels.fetch(ref.channel)
    if (!channel?.isTextBased()) throw new Error(`channel ${ref.channel} is gone`)
    const message = await channel.messages.fetch(ref.message)
    // its picture goes: it showed an account's page, for the decision that has now been made
    await message.edit({ ...cardMessage(card), attachments: [] })
  }

  async dm(user: string, text: string, replyTo?: string, buttons: [string, string][] = []): Promise<string[]> {
    const channel = await this.channelFor({ user })
    const sent: string[] = []
    const parts = chunk(text)
    for (const [i, part] of parts.entries()) {
      const m = await channel.send({
        content: part,
        ...(i === parts.length - 1 && buttons.length ? { components: answerButtons({ buttons }) } : {}),
        allowedMentions: { parse: [] },
        ...(i === 0 && replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}),
      })
      sent.push(m.id)
    }
    return sent
  }

  async typing(user: string): Promise<void> {
    await (await this.channelFor({ user })).sendTyping()
  }

  async say(where: string, text: string, key: string): Promise<string> {
    const channel = await this.channelFor({ channel: where })
    const m = await channel.send({
      ...programMessage(text),
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds,
      // the same post again within a few minutes (the manager stopped before it noted this one) gives this one back
      nonce: new Bun.CryptoHasher('sha256').update(key).digest('hex').slice(0, 25),
      enforceNonce: true,
    })
    return m.id
  }

  // the agents' own bots (bot-setup.ts)

  /** DMs every admin a card for an agent's new bot: how it stands, its name and look, its invite link. */
  async setupCard(id: string, name: string, text: string, invite?: string): Promise<void> {
    if (!this.ready) return
    const answer = setupAnswer(id, name, text, invite)
    const container = new ContainerBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### A new bot: ${name}\n${text}\n\nSet its name and look, then invite it.`.slice(0, 4000)))
      .addActionRowComponents(...answerButtons(answer))
    for (const admin of this.options.admins) {
      try {
        const channel = await this.channelFor({ user: admin })
        await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } })
      } catch (e) {
        this.log(`could not DM ${admin} the card for ${id}'s bot: ${e}`)
      }
    }
  }

  /** DMs every admin a line, with buttons ([custom id, label]) if there are any. Whether anyone got it. */
  async tellAdmins(text: string, buttons: [string, string][] = []): Promise<boolean> {
    if (!this.ready) return false
    let told = false
    for (const admin of this.options.admins) {
      try {
        await this.dm(admin, text, undefined, buttons)
        told = true
      } catch (e) {
        this.log(`could not DM ${admin}: ${e}`)
      }
    }
    return told
  }

  /** Gives a member of a server a role, unless it has it: 'given', or 'had'. Needs Manage Roles, and a role above it. */
  async giveRole(server: string, user: string, role: string): Promise<'given' | 'had'> {
    const guild = await this.client.guilds.fetch(server)
    const member = await guild.members.fetch(user)
    if (member.roles.cache.has(role)) return 'had'
    await member.roles.add(role, 'an agent of the office')
    return 'given'
  }

  private async onBrandingForm(i: ModalSubmitInteraction, agent: string): Promise<void> {
    await i.deferReply({ flags: MessageFlags.Ephemeral })
    if (!this.options.admins.includes(i.user.id)) return void (await i.editReply(NOT_ADMIN))
    if (!this.options.ops.brand) return void (await i.editReply('This office does not set up its agents\' bots.'))
    const file = async (id: string) => {
      const a = i.fields.getUploadedFiles(id, false)?.first()
      if (!a) return undefined
      const response = await fetch(a.url)
      if (!response.ok) throw new Error(`could not download ${a.name}: ${response.status}`)
      return { bytes: new Uint8Array(await response.arrayBuffer()), type: a.contentType ?? 'image/png' }
    }
    try {
      const branding: Branding = {
        name: i.fields.getTextInputValue('name'),
        description: i.fields.getTextInputValue('description'),
        picture: await file('picture'),
        banner: await file('banner'),
      }
      const r = await this.options.ops.brand(agent, branding)
      await i.editReply(r.action.slice(0, 2000))
      await this.post(`${i.user.displayName} set ${agent}'s bot's name and look: ${r.action}`.slice(0, 2000))
    } catch (e) {
      await i.editReply(`${agent}: could not: ${e instanceof Error ? e.message : e}`)
    }
  }

  // Discord's side

  private async onMessage(m: Message): Promise<void> {
    if (m.guildId || m.author.bot || !this.options.people) return
    const answer = this.options.people.dmIn({
      user: { id: m.author.id, name: m.author.displayName },
      channel: m.channelId,
      message: m.id,
      text: m.content,
      attachments: [...m.attachments.values()].map(a => ({ name: a.name, type: a.contentType ?? '', size: a.size, url: a.url })),
      at: m.createdTimestamp,
    })
    if (answer) await m.reply({ content: answer, allowedMentions: { parse: [] } })
  }

  private async onInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isChatInputCommand() && interaction.commandName === 'wstack') return this.onCommand(interaction)
    if (interaction.isButton()) return this.onButton(interaction)
    if (interaction.isModalSubmit()) return this.onForm(interaction)
  }

  private async answer(i: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction, answer: Answer): Promise<void> {
    await i.editReply({
      content: answer.reply.slice(0, 2000),
      files: answer.file ? [new AttachmentBuilder(Buffer.from(answer.file.text), { name: answer.file.name })] : [],
      components: answerButtons(answer),
    })
    if (answer.log) await this.post(answer.log)
  }

  private async onCommand(i: ChatInputCommandInteraction): Promise<void> {
    const options: Record<string, string> = {}
    const sub = i.options.data[0]
    for (const o of sub?.options ?? []) if (o.value !== undefined && o.value !== null) options[o.name] = String(o.value)
    await i.deferReply({ flags: MessageFlags.Ephemeral })
    const layout = i.guildId && i.guildId === this.layout?.server ? this.layout : undefined
    await this.answer(i, await respond({ ...this.options, layout }, i.user.id, i.user.displayName, sub?.name ?? '', options))
  }

  private async onButton(i: ButtonInteraction): Promise<void> {
    const branding = brandingForm(this.options, i.user.id, i.customId)
    if (branding) {
      await i.showModal(brandingModal(branding))
      return
    }
    const opened = form(this.options, i.user.id, i.customId, this.options.people)
    if (opened) {
      const input = new TextInputBuilder()
        .setCustomId('text')
        .setStyle(opened.short ? TextInputStyle.Short : TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(4000)
      if (opened.value) input.setValue(opened.value.slice(0, 4000))
      const modal = new ModalBuilder().setCustomId(opened.id).setTitle(opened.title)
      modal.addLabelComponents(new LabelBuilder().setLabel(opened.label).setTextInputComponent(input))
      await i.showModal(modal)
      return
    }
    const ask = /^ask:([^:]+):(.+)$/.exec(i.customId)
    if (ask && this.options.people) {
      // the card itself shows the answer once it is redrawn; only a refusal is said
      await i.deferUpdate()
      const said = await this.options.people.press(ask[1]!, ask[2]!, { id: i.user.id, name: i.user.displayName })
      if (said) await i.followUp({ content: said, flags: MessageFlags.Ephemeral })
      return
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral })
    const answer = i.customId.startsWith('ask-review:')
      ? { reply: this.options.admins.includes(i.user.id) ? 'That card is answered already, or no longer known.' : NOT_ADMIN }
      : await press(this.options, i.user.id, i.user.displayName, i.customId)
    await this.answer(i, answer)
  }

  private async onForm(i: ModalSubmitInteraction): Promise<void> {
    const brand = /^setup-brand:(.+)$/.exec(i.customId)
    if (brand) return this.onBrandingForm(i, brand[1]!)
    const text = i.fields.getTextInputValue('text')
    const review = /^ask-review:(.+)$/.exec(i.customId)
    if (review && this.options.people) {
      const people = this.options.people
      const card = people.review(review[1]!)
      if (i.isFromMessage()) await i.deferUpdate()
      else await i.deferReply({ flags: MessageFlags.Ephemeral })
      const said = card
        ? await people.press(review[1]!, card.choice ?? 'review', { id: i.user.id, name: i.user.displayName }, text)
        : 'That card is answered already, or no longer known.'
      if (said) await i.followUp({ content: said, flags: MessageFlags.Ephemeral })
      else if (!i.isFromMessage()) await i.editReply('Sent.')
      return
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral })
    await this.answer(i, await submit(this.options, i.user.id, i.user.displayName, i.customId, text))
  }
}
