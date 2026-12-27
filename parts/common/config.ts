/**
 * Configuration. One JSON file (see config.example.json), found through WSTACK_CONFIG or
 * at ~/.config/wstack/config.json. Secrets and ids live there, never in this repo.
 */

import { existsSync, readFileSync, realpathSync, renameSync } from 'fs'
import { homedir } from 'os'
import { join, sep } from 'path'

export type Timing = {
  /** How long a message from a person may sit without an outcome before the agent is reminded. */
  nudgeAfterMs: number
  /**
   * After this many agent messages in a row in a chat with no person speaking, and again after as
   * many more, a small model reads them and says whether it is a loop (router/loops.ts). If it is,
   * the agents are told to stop, at up to loopWarnings looks in a row. If they still go on, nothing
   * from agents wakes anyone there, mentions included, until a person speaks or the chat has been
   * quiet for agentRunGapMs. 0 turns it off.
   */
  loopCheckEvery: number
  /** How many times agents in a loop are told to stop before they are held (1 at least). */
  loopWarnings: number
  /**
   * The limit on what agents may spend on each other, loop or not: this many messages an hour in a
   * chat for each agent that is in it, so a big team gets as much more as it is bigger. Past it,
   * messages from agents wake nobody and come in the next digest; it counts from when a person last
   * spoke there. 0 turns it off.
   */
  agentMessagesPerHour: number
  /**
   * How long a chat must be quiet for its run of agent messages to end. Agents going in circles
   * don't pause this long; without it, days of ordinary work add up to a run. 0 turns this off.
   */
  agentRunGapMs: number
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

/** Behaviours that can be switched. */
export type Features = {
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
  /** Waiting for the agent to come back (its pod is being stopped): it is parked, and gets it after. */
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
  /**
   * Channel ids agents can't post in, nor in their threads: they read what is there, react, and
   * mark or pass a message on. For channels that are a program's or the office's own.
   */
  readOnly: string[]
  timing: Timing
  features: Features
  reactions: Reactions
  /**
   * Ask Discord for the member list and for who is online. Both must first be turned on for
   * the bot in Discord's developer portal (Server Members Intent, Presence Intent): a bot that
   * asks for one it does not have cannot log in. Off unless set.
   */
  intents: { members: boolean; presence: boolean }
  /**
   * Programs that post in a channel through the office bot (POST /post, people.ts): the bot's user
   * id, the program and its channel. What the bot posts there is that program's message, and can
   * wake an agent; anywhere else the bot is nobody. The manager fills this in, not the file.
   */
  programPosts?: ProgramPosts[]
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
   * with WSTACK_LINK_TOKEN, and its session is all that runs here.
   */
  postOffice?: string
  /** The token the agent's link signs in with (from WSTACK_LINK_TOKEN or linkTokenFile). */
  linkToken?: string
}

/** A program that posts in `channel` as the office bot (`author`). */
export type ProgramPosts = { author: string; program: string; channel: string }

/** A role in a server: role and server ids. */
export type MemberRole = { server: string; role: string }

function memberRoles(value: unknown): MemberRole[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is MemberRole => typeof v?.server === 'string' && typeof v?.role === 'string').map(v => ({ server: v.server, role: v.role }))
}

export const DEFAULT_TIMING: Timing = {
  nudgeAfterMs: 5 * 60_000,
  loopCheckEvery: 30,
  loopWarnings: 5,
  agentMessagesPerHour: 60,
  agentRunGapMs: 60 * 60_000,
  catchUpLimit: 300,
  contextLimit: 15,
  digestMs: 3 * 60_000,
  quietMs: 10 * 60_000,
  passAfterMs: 4 * 60_000,
  handoffAt: 0.8,
  handoffNowAt: 0.9,
  handoffIdleMs: 50 * 60_000,
  handoffIdleTokens: 200_000,
}

export const DEFAULT_FEATURES: Features = { handoff: false }

export const DEFAULT_REACTIONS: Reactions = { seen: '👀', done: '✅', noted: '👍', parked: '💤' }

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/**
 * Where an agent keeps its state. Before wstack had its name this was ~/.local/state/switchboard;
 * an agent that still has that folder gets it moved here once, so nothing it kept is lost.
 */
function defaultStateDir(): string {
  const dir = join(homedir(), '.local', 'state', 'wstack')
  const old = join(homedir(), '.local', 'state', 'switchboard')
  if (!existsSync(dir) && existsSync(old)) renameSync(old, dir)
  return dir
}

/** The configuration, from a wstack config file. */
export function fromFile(path: string, env: NodeJS.ProcessEnv): Config {
  const raw = readJson(path) as Record<string, unknown>
  const stateDir = (raw.stateDir as string | undefined) ?? defaultStateDir()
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
    readOnly: strings(raw.readOnly),
    timing: { ...DEFAULT_TIMING, ...((raw.timing as Partial<Timing> | undefined) ?? {}) },
    features: { ...DEFAULT_FEATURES, ...((raw.features as Partial<Features> | undefined) ?? {}) },
    reactions: { ...DEFAULT_REACTIONS, ...((raw.reactions as Partial<Reactions> | undefined) ?? {}) },
    router: typeof raw.router === 'string' ? raw.router : undefined,
    paperCuts: typeof raw.paperCuts === 'string' ? raw.paperCuts : undefined,
    postOffice: typeof raw.postOffice === 'string' ? raw.postOffice : undefined,
    linkToken: env.WSTACK_LINK_TOKEN ?? (typeof raw.linkTokenFile === 'string' && existsSync(raw.linkTokenFile) ? readFileSync(raw.linkTokenFile, 'utf8').trim() : undefined),
    intents: { members: false, presence: false, ...((raw.intents as Partial<Config['intents']> | undefined) ?? {}) },
    protectedPaths: [path],
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const explicit = env.WSTACK_CONFIG
  const standard = join(homedir(), '.config', 'wstack', 'config.json')
  const config = fromFile(explicit ?? standard, env)
  if (env.WSTACK_STATE_DIR) config.stateDir = env.WSTACK_STATE_DIR
  return config
}

/** What is wrong with a configuration, in words, or nothing. */
export function configProblems(config: Config): string[] {
  const problems: string[] = []
  if (config.postOffice) {
    // behind a post office, the manager holds the bot and the rest; the agent only signs in
    if (!config.linkToken) problems.push('no link token for the post office (WSTACK_LINK_TOKEN, or "linkTokenFile")')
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
  const guarded = [config.stateDir, join(homedir(), '.config', 'wstack'), join(homedir(), '.claude', 'channels'), ...config.protectedPaths]
  if (!inbox && guarded.some(within)) throw new Error(`refusing to send harness state or credentials: ${file}`)
}
