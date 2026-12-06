/**
 * The manager's own Discord bot: a plain program, not an agent. It works when the agents, or
 * Claude itself, do not, and its levers cannot be reached by talking a model into them.
 *
 * - Slash commands for the admins, checked here and logged in the ops channel: /status, and
 *   /restart, /fresh, /stop, /start for one agent (or all, for /stop and /start).
 * - Notices in the ops channel when an agent may need an admin (a turn failed, a link has been down
 *   a while), with buttons for what can be done: Restart, Fresh start.
 *
 * It does not chat. What it does is in `respond` and `press`, which take plain values, so tests
 * drive them without Discord; ManagerBot only wires them to a discord.js client.
 */

import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, GatewayIntentBits, MessageFlags,
  type ChatInputCommandInteraction, type ButtonInteraction, type Interaction,
} from 'discord.js'

/** What the bot can have done: the manager's own operations. */
export interface Ops {
  agents(): { id: string; name: string }[]
  restart(name: string): Promise<{ action: string }>
  fresh(name: string, reason?: string): Promise<{ action: string }>
  stop(name: string): Promise<{ action: string }>
  start(name: string): Promise<{ action: string }>
  stopAll(): Promise<{ action: string; stopped: string[] }>
  startAllAgain(): Promise<void>
  status(): Promise<{ name: string; running: boolean; lastReport: { event: string; at: number } | null; freshStarts: number }[]>
}

/** Per agent, what the post office knows: whether its link is up and what it has open. */
export type MailboxState = { name: string; linked: boolean; parked: boolean; open: number; session: string | null }

export type BotDeps = {
  ops: Ops
  admins: string[]
  /** The post office's view of each agent, by name, when there is one. */
  mailboxes?: () => MailboxState[]
}

export type Answer = { reply: string; /** a line for the ops channel */ log?: string }

/** The commands, as Discord registers them. */
export function commands(agents: { name: string }[]) {
  const agent = (all: boolean) => ({
    type: 3, // string
    name: 'agent',
    description: all ? 'Which agent, or all of them' : 'Which agent',
    required: true,
    choices: [...agents.map(a => ({ name: a.name, value: a.name })), ...(all ? [{ name: 'all', value: 'all' }] : [])].slice(0, 25),
  })
  return [
    { name: 'status', description: 'What every agent is doing' },
    { name: 'restart', description: 'Restart an agent where it stands, keeping its conversation', options: [agent(false)] },
    {
      name: 'fresh',
      description: 'Start an agent afresh, with a new conversation',
      options: [agent(false), { type: 3, name: 'reason', description: 'Why (the agent is told)', required: false }],
    },
    { name: 'stop', description: 'Stop an agent (or all) until started again', options: [agent(true)] },
    { name: 'start', description: 'Start a stopped agent (or all) again', options: [agent(true)] },
  ]
}

const NOT_ADMIN = 'Only the admins can use these commands.'

function ago(at: number, now: number): string {
  const s = Math.round((now - at) / 1000)
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`
}

/** A slash command from userId. */
export async function respond(deps: BotDeps, userId: string, userName: string, command: string, options: Record<string, string>, now = Date.now()): Promise<Answer> {
  if (!deps.admins.includes(userId)) return { reply: NOT_ADMIN }
  const target = options.agent ?? ''
  switch (command) {
    case 'status': {
      const status = await deps.ops.status()
      const mailboxes = new Map((deps.mailboxes?.() ?? []).map(d => [d.name, d]))
      const lines = status.map(a => {
        const d = mailboxes.get(a.name)
        const parts = [
          a.running ? 'running' : 'stopped',
          ...(d ? [d.linked ? 'linked' : 'link down', ...(d.parked ? ['parked'] : []), `session ${d.session ?? 'unknown'}`, `${d.open} open`] : []),
          ...(a.lastReport ? [`last report: ${a.lastReport.event} ${ago(a.lastReport.at, now)}`] : []),
          ...(a.freshStarts ? [`${a.freshStarts} fresh start${a.freshStarts === 1 ? '' : 's'} this hour`] : []),
        ]
        return `**${a.name}**: ${parts.join(', ')}`
      })
      return { reply: lines.join('\n') || 'No agents.' }
    }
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
    default:
      return { reply: `no command ${command}` }
  }
}

/** A button on a notice: "restart:<agent name>" or "fresh:<agent name>". */
export async function press(deps: BotDeps, userId: string, userName: string, customId: string): Promise<Answer> {
  if (!deps.admins.includes(userId)) return { reply: NOT_ADMIN }
  const [action, ...rest] = customId.split(':')
  const name = rest.join(':')
  if (action === 'restart') return respond(deps, userId, userName, 'restart', { agent: name })
  if (action === 'fresh') return respond(deps, userId, userName, 'fresh', { agent: name })
  return { reply: 'That button no longer does anything.' }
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

export type BotOptions = BotDeps & {
  token: string
  /** The servers to register the commands in (they show at once there; global ones take an hour). */
  servers: string[]
  /** Where notices and the log of what admins did go. */
  opsChannel?: string
  log?: (line: string) => void
}

export class ManagerBot {
  private client: Client
  private ready = false

  constructor(private readonly options: BotOptions) {
    this.client = new Client({ intents: [GatewayIntentBits.Guilds] })
    this.client.on('interactionCreate', i => void this.onInteraction(i).catch(e => this.log(`interaction failed: ${e}`)))
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  async start(): Promise<void> {
    const ready = new Promise<void>(resolve => this.client.once('clientReady', () => resolve()))
    await this.client.login(this.options.token)
    await ready
    this.ready = true
    const defs = commands(this.options.ops.agents())
    for (const server of this.options.servers) {
      try {
        const guild = await this.client.guilds.fetch(server)
        await guild.commands.set(defs)
      } catch (e) {
        this.log(`could not register the commands in ${server}: ${e}`)
      }
    }
    this.log(`ready as ${this.client.user?.tag}, commands in ${this.options.servers.length} server(s)`)
  }

  async stop(): Promise<void> {
    await this.client.destroy()
  }

  /** Posts to the ops channel: a notice (with buttons for its actions) or a line of the log. */
  async post(text: string, actions: { name: string; actions: ('restart' | 'fresh')[] } | null = null): Promise<void> {
    if (!this.ready || !this.options.opsChannel) return
    try {
      const channel = await this.client.channels.fetch(this.options.opsChannel)
      if (!channel?.isSendable()) return this.log(`the ops channel ${this.options.opsChannel} can't be posted in`)
      await channel.send({ content: text.slice(0, 2000), allowedMentions: { parse: [] }, components: actions ? buttons(actions.name, actions.actions) : [] })
    } catch (e) {
      this.log(`could not post to the ops channel: ${e}`)
    }
  }

  private async onInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isChatInputCommand()) return this.onCommand(interaction)
    if (interaction.isButton()) return this.onButton(interaction)
  }

  private async onCommand(i: ChatInputCommandInteraction): Promise<void> {
    const options: Record<string, string> = {}
    for (const o of i.options.data) if (typeof o.value === 'string') options[o.name] = o.value
    await i.deferReply({ flags: MessageFlags.Ephemeral })
    const answer = await respond(this.options, i.user.id, i.user.displayName, i.commandName, options)
    await i.editReply(answer.reply.slice(0, 2000))
    if (answer.log) await this.post(answer.log)
  }

  private async onButton(i: ButtonInteraction): Promise<void> {
    await i.deferReply({ flags: MessageFlags.Ephemeral })
    const answer = await press(this.options, i.user.id, i.user.displayName, i.customId)
    await i.editReply(answer.reply.slice(0, 2000))
    if (answer.log) await this.post(answer.log)
  }
}
