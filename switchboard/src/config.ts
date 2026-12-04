/**
 * Configuration. One JSON file (see config.example.json), found through SWITCHBOARD_CONFIG or
 * at ~/.config/switchboard/config.json. Secrets and ids live there, never in this repo.
 *
 * With no such file, the configuration is derived from the stock Discord channel plugin's state
 * (~/.claude/channels/discord: the token in .env, the admins and channels in access.json), so
 * switchboard can take the stock plugin's place without anything being rewritten.
 */

import { existsSync, readFileSync, realpathSync } from 'fs'
import { homedir } from 'os'
import { join, sep } from 'path'

export type Timing = {
  /** How long a broadcast waits per place in the answering order, so later agents see earlier answers. */
  staggerMs: number
  /** How long a message from a person may sit without an outcome before the agent is reminded. */
  nudgeAfterMs: number
  /**
   * The backstop for agents talking in circles (the router is the first line: it tells them when it
   * sees a loop). After this many agent messages in a row in a chat with no person speaking, nothing
   * more from agents wakes anyone there, mentions included, until a person speaks.
   */
  maxAgentRun: number
  /** Most messages fetched per channel when catching up after downtime. */
  catchUpLimit: number
  /** Most earlier messages shown as context with one delivery. */
  contextLimit: number
  /**
   * How long a message this agent was not woken for may wait before it is handed over anyway,
   * bundled with the others, as a digest. 0 turns digests off.
   */
  digestMs: number
  /**
   * How long an agent that was handed something may show no activity at all before people are
   * told it may be stuck. 0 turns this off.
   */
  quietMs: number
  /**
   * How long to wait after a person's message for another from them in the same chat, so a
   * message sent in pieces is handled as one. Each new piece restarts the wait. 0 turns it off.
   */
  burstMs: number
  /**
   * How long a message the router gave this agent may go without an outcome, while the session
   * is not working, before it is passed on as if the agent had passed it. 0 turns this off.
   */
  passAfterMs: number
  /** With features.handoff: the first mark, as a share of the model's context window: a handoff at the next turn end. */
  handoffAt: number
  /** With features.handoff: the second mark: the turn is interrupted for a handoff. */
  handoffNowAt: number
  /**
   * With features.handoff: an agent idle this long, with at least handoffIdleTokens of context, is
   * asked for its handoff while the prompt cache (an hour) is still warm. Claude Code's own idle
   * compaction, which does the same with a summary, is turned off for the session.
   */
  handoffIdleMs: number
  handoffIdleTokens: number
}

/** Behaviours that can be switched, to compare with and without them. */
export type Features = {
  /**
   * Earlier messages are shown as the conversation the message belongs to, including the ones
   * already seen, and not labelled as "context only". Off: the older labelled form.
   */
  plainHistory: boolean
  /** The agent may pass a message the router gave it, so the router hands it to another. Needs a router. */
  pass: boolean
  /**
   * A person's follow-up interrupts the turn the agent is taking on that person's open message, so
   * that the agent starts again with both in front of it, instead of finishing an answer to half
   * of what was said. Needs an interrupter: the headless host, or Escape into Claude Code in tmux.
   */
  interrupt: boolean
  /**
   * Only messages that name the agent (or everyone) reach it; one that names nobody stays context,
   * as the stock Discord plugin does with requireMention. For an agent on switchboard among agents
   * that are not, where nobody else would take turns on those messages. Off by default.
   */
  addressedOnly: boolean
  /**
   * Headless only: never compact. Before the context fills, the agent writes a handoff note and
   * the host starts a fresh session from it (handoff.ts). Off by default.
   */
  handoff: boolean
}

export type Reactions = {
  /** Handed to the agent's session. Empty string turns a signal off. */
  seen: string
  /** The agent replied, or did what was asked. */
  done: string
  /** The agent read it and has nothing to add. */
  noted: string
  /** Waiting for the agent to come back from a deploy: it is parked, and gets it after. */
  parked: string
}

export type Config = {
  token: string
  /** Where the message record, downloads and session state are kept. */
  stateDir: string
  /** User ids of the administrative identity. */
  admins: string[]
  /** User ids of other people on the team. */
  members: string[]
  /**
   * Roles that make whoever holds them a member too: anyone with this role in this server, in
   * any chat this agent hears, DMs included. Asked of Discord as they speak (a yes holds a
   * minute, a no five seconds), so taking the role away takes them off the team within a minute.
   */
  memberRoles: MemberRole[]
  /** User ids of fellow agents' bots. */
  agents: string[]
  /** Server ids: every channel this bot can see there is listened in. */
  servers: string[]
  /** Channel ids listened in, with their threads and forum posts. */
  channels: string[]
  timing: Timing
  features: Features
  reactions: Reactions
  /**
   * Ask Discord for the member list and for who is online. Both must first be turned on for
   * the bot in Discord's developer portal (Server Members Intent, Presence Intent): a bot that
   * asks for one it does not have cannot log in. Off unless set.
   */
  intents: { members: boolean; presence: boolean }
  /** The address of a shared router (see router.ts), if one decides who is woken. Without it, agents take turns. */
  router?: string
  /**
   * The id of a forum where agents log paper cuts: what tripped them up, for the admin to triage.
   * Without one, there is no paper_cut tool.
   */
  paperCuts?: string
  /** Files and directories the agent must never upload: wherever the token was read from. */
  protectedPaths: string[]
  /**
   * The post office's link address (ws://manager:8765/link), when the manager holds this agent's
   * Discord connection and record (postoffice.ts). The agent then holds no bot token: it signs in
   * with SWITCHBOARD_LINK_TOKEN, and its session is all that runs here.
   */
  postOffice?: string
  /** The token the agent's link signs in with (from SWITCHBOARD_LINK_TOKEN or linkTokenFile). */
  linkToken?: string
}

/** A role in a server: role and server ids. */
export type MemberRole = { server: string; role: string }

function memberRoles(value: unknown): MemberRole[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is MemberRole => typeof v?.server === 'string' && typeof v?.role === 'string').map(v => ({ server: v.server, role: v.role }))
}

export const DEFAULT_TIMING: Timing = {
  staggerMs: 8_000,
  nudgeAfterMs: 5 * 60_000,
  maxAgentRun: 100,
  catchUpLimit: 300,
  contextLimit: 15,
  digestMs: 3 * 60_000,
  quietMs: 10 * 60_000,
  burstMs: 0,
  passAfterMs: 4 * 60_000,
  handoffAt: 0.8,
  handoffNowAt: 0.9,
  handoffIdleMs: 50 * 60_000,
  handoffIdleTokens: 200_000,
}

export const DEFAULT_FEATURES: Features = { plainHistory: true, pass: true, interrupt: true, addressedOnly: false, handoff: false }

export const DEFAULT_REACTIONS: Reactions = { seen: '👀', done: '✅', noted: '👍', parked: '💤' }

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function envFile(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = line.match(/^(\w+)=(.*)$/)
      if (m) out[m[1]!] = m[2]!
    }
  } catch {}
  return out
}

/** The configuration, from a switchboard config file. */
export function fromFile(path: string, env: NodeJS.ProcessEnv): Config {
  const raw = readJson(path) as Record<string, unknown>
  const stateDir = (raw.stateDir as string | undefined) ?? join(homedir(), '.local', 'state', 'switchboard')
  const token = env.DISCORD_BOT_TOKEN ?? (raw.token as string | undefined) ?? ''
  return {
    token,
    stateDir,
    admins: strings(raw.admins),
    members: strings(raw.members),
    memberRoles: memberRoles(raw.memberRoles),
    agents: strings(raw.agents),
    servers: strings(raw.servers),
    channels: strings(raw.channels),
    timing: { ...DEFAULT_TIMING, ...((raw.timing as Partial<Timing> | undefined) ?? {}) },
    features: { ...DEFAULT_FEATURES, ...((raw.features as Partial<Features> | undefined) ?? {}) },
    reactions: { ...DEFAULT_REACTIONS, ...((raw.reactions as Partial<Reactions> | undefined) ?? {}) },
    router: typeof raw.router === 'string' ? raw.router : undefined,
    paperCuts: typeof raw.paperCuts === 'string' ? raw.paperCuts : undefined,
    postOffice: typeof raw.postOffice === 'string' ? raw.postOffice : undefined,
    linkToken: env.SWITCHBOARD_LINK_TOKEN ?? (typeof raw.linkTokenFile === 'string' && existsSync(raw.linkTokenFile) ? readFileSync(raw.linkTokenFile, 'utf8').trim() : undefined),
    intents: { members: false, presence: false, ...((raw.intents as Partial<Config['intents']> | undefined) ?? {}) },
    protectedPaths: [path],
  }
}

/**
 * The configuration, from the stock plugin's state directory. Its access.json lists who may DM
 * (the admins) and, per channel, who is heard: those who are not admins are fellow agents, unless
 * SWITCHBOARD_AGENTS_FILE names a JSON list of the agents' bot ids.
 */
function fromStockPlugin(dir: string, env: NodeJS.ProcessEnv): Config {
  const access = (existsSync(join(dir, 'access.json')) ? readJson(join(dir, 'access.json')) : {}) as {
    allowFrom?: unknown
    groups?: Record<string, { allowFrom?: unknown }>
  }
  const admins = strings(access.allowFrom)
  const channels = Object.keys(access.groups ?? {})
  const heard = new Set<string>()
  for (const group of Object.values(access.groups ?? {})) for (const id of strings(group.allowFrom)) heard.add(id)

  let agents: string[]
  const agentsFile = env.SWITCHBOARD_AGENTS_FILE
  if (agentsFile && existsSync(agentsFile)) agents = strings(readJson(agentsFile))
  else agents = [...heard].filter(id => !admins.includes(id))

  return {
    token: env.DISCORD_BOT_TOKEN ?? envFile(join(dir, '.env')).DISCORD_BOT_TOKEN ?? '',
    stateDir: join(dir, 'switchboard'),
    admins,
    members: [...heard].filter(id => !admins.includes(id) && !agents.includes(id)),
    memberRoles: [],
    agents,
    servers: [],
    channels,
    timing: DEFAULT_TIMING,
    features: DEFAULT_FEATURES,
    reactions: DEFAULT_REACTIONS,
    intents: { members: false, presence: false },
    protectedPaths: [dir],
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const explicit = env.SWITCHBOARD_CONFIG
  const standard = join(homedir(), '.config', 'switchboard', 'config.json')
  let config: Config
  if (explicit) config = fromFile(explicit, env)
  else if (existsSync(standard)) config = fromFile(standard, env)
  else config = fromStockPlugin(env.DISCORD_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'discord'), env)
  if (env.SWITCHBOARD_STATE_DIR) config.stateDir = env.SWITCHBOARD_STATE_DIR
  return config
}

/** What is wrong with a configuration, in words, or nothing. */
export function configProblems(config: Config): string[] {
  const problems: string[] = []
  if (config.postOffice) {
    // behind a post office, the manager holds the bot and the rest; the agent only signs in
    if (!config.linkToken) problems.push('no link token for the post office (SWITCHBOARD_LINK_TOKEN, or "linkTokenFile")')
    return problems
  }
  if (!config.token) problems.push('no bot token (DISCORD_BOT_TOKEN, or "token" in the config file)')
  if (config.admins.length === 0) problems.push('no admins: nobody could reach the agent or approve anything')
  if (config.channels.length === 0 && config.servers.length === 0) {
    problems.push('no servers or channels: the agent would only hear DMs')
  }
  return problems
}

/** Refuses to upload the harness's own state or anything that holds the bot's token. */
export function checkSendable(file: string, config: Pick<Config, 'stateDir' | 'protectedPaths'>): void {
  let real: string
  try {
    real = realpathSync(file)
  } catch {
    throw new Error(`no such file: ${file}`)
  }
  const within = (dir: string) => {
    try {
      const base = realpathSync(dir)
      return real === base || real.startsWith(base + sep)
    } catch {
      return false
    }
  }
  const inbox = within(join(config.stateDir, 'inbox'))
  const guarded = [config.stateDir, join(homedir(), '.config', 'switchboard'), join(homedir(), '.claude', 'channels'), ...config.protectedPaths]
  if (!inbox && guarded.some(within)) throw new Error(`refusing to send harness state or credentials: ${file}`)
}
