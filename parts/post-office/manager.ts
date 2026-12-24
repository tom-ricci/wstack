#!/usr/bin/env bun
/**
 * The manager: one service for a group of agents, doing what no agent can do from inside its
 * own session. It is meant to grow into a management container that sits beside the agents'
 * containers; for now it does two things.
 *
 * - Routing: deciding which agents are woken for a message that names nobody (router.ts). Given
 *   `decide` and `convert`, the model is asked by the router service (decide.ts) and files are
 *   turned into previews by the converter (convert.ts), so the manager needs no login and no way out.
 * - Supervising: starting each agent's session, answering the confirmation Claude Code asks for
 *   at start, and starting an agent afresh when its harness reports that a turn was refused.
 *   A refused message stays in a session's history and every later turn is refused with it, so
 *   only a new session recovers; the agent's message record is kept, its conversation is not.
 *
 * How an agent is started and stopped is behind a small Runner: each agent restarting itself, or
 * pods in Kubernetes.
 *
 *   WSTACK_MANAGER_CONFIG=/path/manager.json bun src/manager.ts
 */

import { type BlindJobsConfig, kubernetesBlindJobs } from './blind-jobs.ts'
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { fromFile, type ProgramPosts } from '@wstack/common/config.ts'
import { curedByFreshStart, signedOut } from '@wstack/common/turn-errors.ts'
import { DiscordTransport } from './discord.ts'
import { ManagerBot, type Ops } from './bot.ts'
import { BotSetups } from './bot-setup.ts'
import { Desktops } from './desktops.ts'
import { Logins, LOGINS_EVERY_MS } from './logins.ts'
import { Web } from './web.ts'
import type { ServerLayout } from './server-layout.ts'
import { PostOffice } from './postoffice.ts'
import { announcement, readAnnounced, writeAnnounced, type PatchNote } from './announce.ts'
import { MAX_WAIT_SECONDS as PEOPLE_WAIT_SECONDS, People } from './people.ts'
import { Lines } from './lines.ts'
import { noLog, noteLoops, noteRouter, OfficeLogSender, officeLogConfig, type Attrs, type OfficeLog } from './office-log.ts'
import { Computers } from './computers.ts'
import { createLoops, LOOP_JUDGE, type LoopRequest, type LoopVerdict, remoteLoop } from '@wstack/router/loops.ts'
import { askModel } from '@wstack/router/decide.ts'
import { createRouter, type PassRequest, type RouterAgent, type RouterConfig, type SelectRequest } from '@wstack/router/router.ts'

/** A code for pairing a device with an agent's Remote Control, or why there is none (see pairing in createManager). */
export type Pairing = { code?: string; expiresAt?: number; device?: string; off?: string; error?: string }

export type ManagedAgent = RouterAgent & {
  /**
   * The agent's id in the office (the chart's agents[].id): its mailbox in the post office, and
   * what /wstack and the wstack CLI call it. `id` is its bot's.
   */
  mailbox?: string
  /** In Kubernetes: the agent's pod, and the StatefulSet that keeps it running. */
  pod?: string
  statefulSet?: string
}

export type ManagerConfig = Omit<RouterConfig, 'agents'> & {
  /** How agents are started and restarted: 'self' (each restarts itself, the default) or 'kubernetes'. */
  runner?: 'self' | 'kubernetes'
  /** The Kubernetes namespace the team lives in, for the kubernetes runner. */
  namespace?: string
  /** The address to listen on. 127.0.0.1 unless agents reach the manager over a network of their own. */
  host?: string
  agents: ManagedAgent[]
  /** Most fresh starts of one agent per hour, so one bad message cannot restart it forever. */
  maxFreshStartsPerHour?: number
  /** A unix socket for admin orders without the secret: on a host, only root opens it. */
  adminSocket?: string
  /**
   * The post office (postoffice.ts): agents whose Discord connection, record and delivery rules run
   * here, each reaching its session over a link at /link. Each mailbox names the agent's harness
   * config (as the agent would have it), and the files holding its bot token and its link token.
   */
  postOffice?: {
    dir: string
    mailboxes: { id: string; config: string; botTokenFile: string; linkTokenFile: string }[]
    /**
     * Programs that may send agents messages (POST /say) and ask people through the office bot
     * (people.ts), each with the file holding its token. `dms`: it also takes what admins DM the
     * office bot. `channel`: it posts there through the office bot (POST /post), for the router to
     * give to an agent.
     */
    programs?: { name: string; tokenFile: string; dms?: boolean; channel?: string }[]
    /** The office's patch notes (the values' patchNotes): posted for people once, and handed to every agent once. */
    patchNotes?: PatchNote[]
    /**
     * context.dev for web_read (web.ts): the file with its API key, the caps (credits per agent a
     * day, for the office a month) and the requests at once. Without it, agents don't get web_read.
     */
    web?: { keyFile: string; perAgentDaily?: number; monthly?: number; concurrency?: number; blockedHosts?: string[]; api?: string }
    /**
     * The agents with a desktop (parts/desktop), by id, and whether admins can open them. Without it, or
     * without the office bot, no agent gets the tools that ask about one (desktops.ts).
     */
    desktops?: { agents: string[]; open: boolean }
    /**
     * Blind research runs (blind-jobs.ts): the agents that may start them (by id), and how their
     * Jobs are made. Without it, no agent can.
     */
    blind?: BlindJobsConfig & { agents: string[] }
  }
  /**
   * The office bot (bot.ts): /wstack for the admins, notices with buttons in the ops channel, and
   * programs' cards and DM conversations (people.ts). A bot of its own, not one of the agents'.
   */
  bot?: {
    tokenFile: string
    /** Who may use its commands and buttons: Discord user ids. */
    admins: string[]
    /** The servers its commands are registered in. */
    servers: string[]
    /** Where it posts notices and what admins did. */
    opsChannel?: string
    /** Where it posts patch notes for people: wstack's changelog and the office's own notes. */
    announcements?: string
  }
  /**
   * The office sets up its agents' own bots (bot-setup.ts): their intents and install settings at
   * start, a card to the admins for a new one (its name and look, its invite link), and `role` (the
   * agents' role) for each in the office's servers. The invite link adds a bot to `server` (else the
   * first of bot.servers) with `permissions`.
   */
  botSetup?: { role?: string; server?: string; permissions?: string }
  /** Roles, categories and channels the office bot maintains on start and on /wstack apply. */
  serverLayout?: ServerLayout
  /** The office's version (the chart's), for the patch notes. */
  version?: string
  /** wstack's changelog, which the image carries. */
  changelog?: string
}

export type Report = { agent: string; event: 'failed'; error?: string }

/** Starts and stops agent sessions. */
export interface Runner {
  running(agent: ManagedAgent): Promise<boolean>
  start(agent: ManagedAgent, fresh: boolean, reason?: string): Promise<void>
  /** Stops an agent until someone starts it again: the stop switch. Not every runner can. */
  stop?(agent: ManagedAgent): Promise<void>
  /** The last lines the agent's container wrote. Not every runner can. */
  logs?(agent: ManagedAgent, lines: number): Promise<string>
}

/**
 * For agents that restart themselves (containers whose session ending restarts them): the
 * manager's answer to the agent's report is all it takes, so there is nothing to do here.
 */
export const selfRunner: Runner = {
  async running() {
    return true
  },
  async start() {},
}

/**
 * Agents as pods in Kubernetes. The manager talks to the cluster's API with the identity its pod
 * was given, and that identity is allowed exactly four things on the named agents: to look at a
 * pod, to read its log, to delete it (its StatefulSet starts it again, which is a restart), and to
 * scale its StatefulSet (to zero is the stop switch). A fresh start after a refusal needs none of
 * these: the agent ends its own session and the cluster brings it back.
 */
export function kubernetesRunner(namespace: string, fetcher: typeof fetch = fetch, dir = '/var/run/secrets/kubernetes.io/serviceaccount'): Runner {
  const base = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT ?? '443'}`
  const request = (method: string, path: string, body?: unknown, type = 'application/json') =>
    fetcher(base + path, {
      method,
      headers: { authorization: `Bearer ${readFileSync(`${dir}/token`, 'utf8').trim()}`, 'content-type': type },
      body: body === undefined ? undefined : JSON.stringify(body),
      // the cluster's own certificate authority, which every pod is given
      tls: { ca: readFileSync(`${dir}/ca.crt`, 'utf8') },
    } as RequestInit)
  const call = async (method: string, path: string, body?: unknown, type = 'application/json') => {
    const response = await request(method, path, body, type)
    if (!response.ok && response.status !== 404) throw new Error(`${method} ${path}: ${response.status} ${(await response.text()).slice(0, 200)}`)
    return response.status === 404 ? null : ((await response.json()) as { status?: { phase?: string } })
  }
  const scale = (agent: ManagedAgent, replicas: number) =>
    call('PATCH', `/apis/apps/v1/namespaces/${namespace}/statefulsets/${agent.statefulSet}/scale`, { spec: { replicas } }, 'application/merge-patch+json')
  return {
    async running(agent) {
      return (await call('GET', `/api/v1/namespaces/${namespace}/pods/${agent.pod}`))?.status?.phase === 'Running'
    },
    async start(agent, fresh) {
      if (fresh) return // the agent does this itself (see selfRunner)
      await scale(agent, 1)
      await call('DELETE', `/api/v1/namespaces/${namespace}/pods/${agent.pod}`)
    },
    async stop(agent) {
      await scale(agent, 0)
      // the stop switch doesn't wait for a handoff, as a pod's own grace period would: the next
      // start resumes the conversation once to have it written (parts/desk/handoff.ts)
      await call('DELETE', `/api/v1/namespaces/${namespace}/pods/${agent.pod}?gracePeriodSeconds=15`)
    },
    async logs(agent, lines) {
      const response = await request('GET', `/api/v1/namespaces/${namespace}/pods/${agent.pod}/log?container=agent&tailLines=${lines}`)
      if (response.status === 404) return ''
      if (!response.ok) throw new Error(`the log of ${agent.pod}: ${response.status} ${(await response.text()).slice(0, 200)}`)
      return response.text()
    },
  }
}

export { curedByFreshStart, signedOut } from '@wstack/common/turn-errors.ts'

/** Whether another fresh start is allowed, given when the earlier ones were. */
export function mayRestart(earlier: number[], now: number, perHour: number): boolean {
  return earlier.filter(t => now - t < 60 * 60_000).length < perHour
}

/** What the manager's own bot is told: something an admin may want to act on. */
export type Notice = { agent: string; name: string; text: string; actions: ('restart' | 'fresh')[] }

/** Per agent, what the post office knows: whether its link is up and what it has open. */
export type MailboxState = { linked: boolean; parked: boolean; open: number; session: string | null }

/** One agent, as /wstack status and `wstack status` show it. */
export type AgentStatus = {
  /** Its id in the office (its mailbox's), or its bot's when it has none. */
  id: string
  name: string
  running: boolean
  lastReport: (Report & { at: number }) | null
  freshStarts: number
  /** When its login stops working (logins.ts), if it has such a date. */
  loginExpiresAt?: number
  mailbox?: MailboxState
}

/** An agent's desk is not there to be asked (its link is down): said instead of an answer. */
export class DeskAway extends Error {}

export type ManagerHooks = {
  /**
   * Asks an agent to start afresh by itself (behind a post office: over its link). Without it, a
   * fresh start is the runner's, and a runner of agents that restart themselves cannot do one.
   */
  askFresh?: (agent: ManagedAgent, reason: string) => Promise<boolean>
  /** Agents in a chat are in a loop, for the agents in it, and the people if it goes on. */
  loop?: (verdict: LoopVerdict) => void
  /** A notice for the admins (the manager's bot posts it, with buttons). */
  notice?: (notice: Notice) => void
  /**
   * Calls the agent's desk over its link (parts/desk/admin.ts): its signing key, a sign-in.
   * Throws DeskAway when the link is down.
   */
  desk?: (agent: ManagedAgent, method: string, args?: unknown) => Promise<unknown>
  /** What the post office knows of the agent's mailbox, when there is one. */
  mailbox?: (agent: ManagedAgent) => MailboxState | undefined
  /** When the agent's login stops working, if it has such a date (logins.ts). */
  loginExpiresAt?: (agent: ManagedAgent) => number | undefined
  /** The agent has just been signed in. */
  signedIn?: (agent: ManagedAgent) => void
  /** Hands the agent's session a message, as a local one from `from` (kept until the agent takes it). */
  tell?: (agent: ManagedAgent, from: string, text: string) => { seq: number; delivered: boolean }
}

export function createManager(
  config: ManagerConfig,
  runner: Runner = selfRunner,
  log: (entry: Record<string, unknown>) => void = () => {},
  hooks: ManagerHooks = {},
  logs: OfficeLog = noLog,
) {
  const mailboxOf = (bot: string) => config.agents.find(a => a.id === bot)?.mailbox ?? bot
  const router = createRouter(config, undefined, undefined, undefined, undefined, noteRouter(logs, mailboxOf))
  const loops = createLoops(
    config.decide ? remoteLoop(config.decide) : text => askModel(config.model, LOOP_JUDGE, text),
    verdict => hooks.loop?.(verdict),
    noteLoops(logs),
    line => log({ error: line }),
  )
  const freshStarts = new Map<string, number[]>()
  const last = new Map<string, Report & { at: number }>()
  const restarting = new Set<string>()

  function find(name: string): ManagedAgent | undefined {
    const n = name.trim().toLowerCase()
    return config.agents.find(a => a.id === name || a.mailbox === n || a.name.toLowerCase() === n)
  }

  /** Asks an agent's desk, with what to say when it cannot be asked. */
  /**
   * A code that pairs a device (a phone's ChatGPT app) with a Codex agent's Remote Control, typed in
   * the app; it works for a few minutes, the pairing it makes for good. off: the agent has nothing
   * to pair (no Remote Control, or a Claude agent, whose session shows on its account by itself).
   */
  async function pairing(agent: ManagedAgent): Promise<Pairing> {
    try {
      const r = await desk<{ code: string; expiresAt: number; name: string } | { off: string }>(agent, 'remote-control-pair')
      if ('off' in r) return { off: r.off }
      log({ agent: agent.name, action: 'remote control pairing code' })
      return { code: r.code, expiresAt: r.expiresAt, device: r.name }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }

  async function desk<T>(agent: ManagedAgent, method: string, args?: unknown): Promise<T> {
    if (!hooks.desk) throw new DeskAway('the agents are not behind a post office here, so their desks cannot be asked')
    return (await hooks.desk(agent, method, args)) as T
  }

  /** ask: an admin's order, so the agent has to be told (a refusal's report is answered instead). */
  async function freshStart(agent: ManagedAgent, reason: string, ask = false): Promise<void> {
    if (restarting.has(agent.id)) return
    const now = Date.now()
    const earlier = freshStarts.get(agent.id) ?? []
    if (!mayRestart(earlier, now, config.maxFreshStartsPerHour ?? 3)) {
      log({ agent: agent.name, action: 'not restarted', why: 'too many fresh starts in the last hour' })
      return
    }
    freshStarts.set(agent.id, [...earlier, now])
    restarting.add(agent.id)
    try {
      // a moment for the agent's own line about the failure to reach the chat
      await Bun.sleep(4000)
      log({ agent: agent.name, action: 'fresh start', reason })
      if (!(ask && (await hooks.askFresh?.(agent, reason)))) await runner.start(agent, true, reason)
    } finally {
      restarting.delete(agent.id)
    }
  }

  return {
    select: (request: SelectRequest) => router.ask(request),
    preview: (request: Parameters<typeof router.preview>[0]) => router.preview(request),
    pass: (request: PassRequest) => router.pass(request),
    handovers: (agent: string) => router.handovers(agent),
    loop: (request: LoopRequest) => loops(request),

    /** What an agent's harness tells the manager about its session. */
    async report(report: Report): Promise<{ action: string }> {
      const agent = config.agents.find(a => a.id === report.agent)
      if (!agent) return { action: 'unknown agent' }
      last.set(agent.id, { ...report, at: Date.now() })
      log({ ...report, agent: agent.name })
      if (report.event === 'failed' && curedByFreshStart(report.error)) {
        // the answer is what starts it afresh: the harness (here or in the post office) acts on it
        void freshStart(agent, 'a message was refused by the model').catch(e => log({ agent: agent.name, error: String(e) }))
        return { action: 'fresh start' }
      }
      if (report.event === 'failed' && signedOut(report.error)) {
        hooks.notice?.({
          agent: agent.id,
          name: agent.name,
          text: `${agent.name} isn't signed in (${(report.error ?? '').slice(0, 200)}). Sign it in again with \`/wstack login agent:${agent.mailbox ?? agent.id}\`, then restart it.`,
          actions: ['restart'],
        })
        return { action: 'noted' }
      }
      if (report.event === 'failed') {
        hooks.notice?.({ agent: agent.id, name: agent.name, text: `${agent.name}'s turn failed: ${(report.error ?? 'no reason given').slice(0, 300)}`, actions: ['restart', 'fresh'] })
      }
      return { action: 'noted' }
    },

    /** Restarts one agent (its pod; it hands off first): for one that is stuck. */
    async restart(name: string): Promise<{ action: string }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      log({ agent: agent.name, action: 'restart' })
      await runner.start(agent, false)
      return { action: 'restarted' }
    },

    /** The stop switch: every agent is stopped and stays stopped until started again. */
    async stopAll(): Promise<{ action: string; stopped: string[] }> {
      if (!runner.stop) return { action: 'this runner cannot stop agents', stopped: [] }
      const stopped: string[] = []
      for (const agent of config.agents) {
        await runner.stop(agent)
        stopped.push(agent.name)
      }
      log({ action: 'stop all', stopped })
      return { action: 'stopped', stopped }
    },

    async startAllAgain(): Promise<void> {
      for (const agent of config.agents) await runner.start(agent, false)
    },

    /** A new conversation for one agent, by an admin's order (still at most a few an hour). */
    async fresh(name: string, reason = 'an admin asked for a fresh start'): Promise<{ action: string }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      const before = (freshStarts.get(agent.id) ?? []).length
      await freshStart(agent, reason, true)
      return { action: (freshStarts.get(agent.id) ?? []).length > before ? 'started afresh' : 'not started afresh: too many fresh starts in the last hour' }
    },

    /** Stops one agent until someone starts it again. */
    async stop(name: string): Promise<{ action: string }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      if (!runner.stop) return { action: 'this runner cannot stop agents' }
      await runner.stop(agent)
      log({ agent: agent.name, action: 'stop' })
      return { action: 'stopped' }
    },

    /** Starts one stopped agent again (or restarts a running one), keeping its conversation. */
    async start(name: string): Promise<{ action: string }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      await runner.start(agent, false)
      log({ agent: agent.name, action: 'start' })
      return { action: 'started' }
    },

    /** The agents, by id (the office's, else the bot's) and name, for whoever lists them (the bot's commands). */
    agents(): { id: string; name: string }[] {
      return config.agents.map(a => ({ id: a.mailbox ?? a.id, name: a.name }))
    },

    async status(): Promise<AgentStatus[]> {
      return Promise.all(
        config.agents.map(async a => {
          const mailbox = hooks.mailbox?.(a)
          const loginExpiresAt = hooks.loginExpiresAt?.(a)
          return {
            id: a.mailbox ?? a.id,
            name: a.name,
            running: await runner.running(a).catch(() => false),
            lastReport: last.get(a.id) ?? null,
            freshStarts: (freshStarts.get(a.id) ?? []).length,
            ...(loginExpiresAt ? { loginExpiresAt } : {}),
            ...(mailbox ? { mailbox } : {}),
          }
        }),
      )
    },

    /** The last lines the agent's container wrote, or why there are none. */
    async logs(name: string, lines = 100): Promise<{ action: string; name?: string; text?: string }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      if (!runner.logs) return { action: 'this runner cannot read logs' }
      const n = Math.max(1, Math.min(5000, Math.floor(lines) || 100))
      return { action: 'read', name: agent.name, text: await runner.logs(agent, n) }
    },

    /**
     * Starts the sign-in on the agent's desk: the link to sign in at. A Codex agent's comes with
     * the code to type on that page; a Claude agent's page shows a code to send back (loginCode).
     */
    async login(name: string, console = false): Promise<{ action: string; name?: string; url?: string; code?: string }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      log({ agent: agent.name, action: 'login' })
      const { url, code } = await desk<{ url: string; code?: string }>(agent, 'login-start', { console })
      return code ? { action: 'waiting for the code to be entered', name: agent.name, url, code } : { action: 'waiting for the code', name: agent.name, url }
    },

    /**
     * The code the sign-in page showed, for the login started on the agent's desk (for Codex: whether
     * it finished). A Codex agent with Remote Control is then paired too: a device stays paired, so
     * signing in is when it's done (pairing, below), and the answer carries the code.
     */
    async loginCode(name: string, code: string): Promise<{ action: string; ok?: boolean; message?: string; pairing?: Pairing }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      const answer = await desk<{ ok: boolean; message: string }>(agent, 'login-code', { code })
      log({ agent: agent.name, action: answer.ok ? 'signed in' : 'sign-in failed', message: answer.message })
      const signed = { action: answer.ok ? 'signed in' : 'not signed in', ...answer }
      if (!answer.ok) return signed
      hooks.signedIn?.(agent)
      const p = await pairing(agent)
      return p.off ? signed : { ...signed, pairing: p }
    },

    /** A code that pairs another device with the agent's Remote Control (the first comes with its sign-in). */
    async pairDevice(name: string): Promise<{ action: string; name?: string } & Pairing> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      const p = await pairing(agent)
      return { action: p.code ? 'pairing code' : (p.error ?? p.off ?? 'no code'), name: agent.name, ...p }
    },

    /** A link that opens the agent's desktop for an hour, with control of it. Whoever holds it gets in. */
    async desktop(name: string): Promise<{ action: string; name?: string; url?: string; expiresAt?: number }> {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      const link = await desk<{ url: string; expiresAt: number }>(agent, 'desktop-link')
      log({ agent: agent.name, action: 'desktop link' })
      return { action: 'desktop link', name: agent.name, ...link }
    },

    /** Each agent's public signing key (null: none yet), or why it could not be read. */
    async signingKeys(): Promise<{ id: string; name: string; key: string | null; error?: string }[]> {
      return Promise.all(
        config.agents.map(async a => {
          const id = a.mailbox ?? a.id
          try {
            return { id, name: a.name, key: (await desk<{ key: string | null }>(a, 'signing-key')).key }
          } catch (e) {
            return { id, name: a.name, key: null, error: e instanceof Error ? e.message : String(e) }
          }
        }),
      )
    },

    /** An admin's message to an agent's session, as a local message (from the wstack CLI). */
    tell(name: string, text: string, from = 'admin'): { action: string; seq?: number; delivered?: boolean } {
      const agent = find(name)
      if (!agent) return { action: 'unknown agent' }
      if (!hooks.tell) return { action: 'the agents are not behind a post office here' }
      if (!text.trim()) return { action: 'nothing to say' }
      log({ agent: agent.name, action: 'tell', from })
      return { action: 'sent', ...hooks.tell(agent, from, text) }
    },
  }
}

/** A bot's user id, from its token: a token's first part is its bot's id, in base64. Null if it isn't one. */
export function botIdOfToken(token: string): string | null {
  const first = token.trim().split('.')[0] ?? ''
  try {
    const id = Buffer.from(first, 'base64').toString('utf8')
    return /^[0-9]{15,22}$/.test(id) ? id : null
  } catch {
    return null
  }
}

/**
 * The bot ids the chart was not given (an agent's botId is optional), from the tokens: each agent's
 * own, and in every mailbox's config, the other agents' (so it knows them for agents).
 */
export function fillBotIds(
  config: ManagerConfig,
  mailboxes: { id: string; config: { token: string; agents: string[] } }[],
): void {
  const ids = new Map(mailboxes.map(m => [m.id, botIdOfToken(m.config.token)]))
  for (const agent of config.agents) {
    const id = agent.mailbox ? ids.get(agent.mailbox) : null
    if (!agent.id && id) agent.id = id
  }
  for (const m of mailboxes) {
    for (const [other, id] of ids) if (other !== m.id && id && !m.config.agents.includes(id)) m.config.agents.push(id)
  }
}

/** The programs that post in a channel of their own, as the mailboxes know them: by the office bot's id. */
export function postsOf(config: Pick<ManagerConfig, 'postOffice'>, officeBotToken: string): ProgramPosts[] {
  const author = botIdOfToken(officeBotToken)
  if (!author) return []
  return (config.postOffice?.programs ?? []).flatMap(p => (p.channel ? [{ author, program: p.name, channel: p.channel }] : []))
}

if (import.meta.main) {
  const path = process.env.WSTACK_MANAGER_CONFIG
  if (!path) {
    console.error('WSTACK_MANAGER_CONFIG is not set')
    process.exit(1)
  }
  const config = { port: 8765, model: 'sonnet', ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<ManagerConfig>) } as ManagerConfig
  const logFile = config.log?.replace(/decisions\.jsonl$/, 'manager.jsonl')
  // the office's own part of its logs, when the chart has them on
  const logsAt = officeLogConfig()
  const logs = logsAt ? new OfficeLogSender({ ...logsAt, log: line => console.error(`wstack ${line}`) }) : null
  const runner = config.runner === 'kubernetes' ? kubernetesRunner(config.namespace ?? 'default') : selfRunner
  // the orders that stop and restart agents are only taken with this secret. agents never have it
  const adminSecret = process.env.WSTACK_ADMIN_SECRET
  // the manager's bot and the post office both come after the manager; the hooks reach them late
  let bot: ManagerBot | null = null
  let office: PostOffice | null = null
  let logins: Logins | null = null
  const mailboxOf = (agent: ManagedAgent) =>
    office ? (agent.mailbox && office.mailboxes.get(agent.mailbox)) || [...office.mailboxes.values()].find(d => d.transport.me().id === agent.id) : undefined
  const mailboxes = (config.postOffice?.mailboxes ?? []).map(d => {
    const harness = fromFile(d.config, { DISCORD_BOT_TOKEN: readFileSync(d.botTokenFile, 'utf8').trim() })
    return {
      id: d.id,
      config: { ...harness, protectedPaths: [...harness.protectedPaths, d.botTokenFile, d.linkTokenFile] },
      linkToken: readFileSync(d.linkTokenFile, 'utf8').trim(),
    }
  })
  // an agent's bot id, when the chart was not given it, is in its token
  fillBotIds(config, mailboxes)
  const programPosts = postsOf(config, config.bot ? readFileSync(config.bot.tokenFile, 'utf8') : '')
  for (const m of mailboxes) m.config.programPosts = programPosts
  const manager = createManager(
    config,
    runner,
    entry => {
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
      console.error(`wstack manager: ${line}`)
      if (logFile) appendFileSync(logFile, line + '\n')
      const { agent, action, event, ...said } = entry
      const id = config.agents.find(a => a.name === agent)?.mailbox ?? ''
      logs?.note('manager', id, { action: String(action ?? event ?? 'error'), ...(said as Attrs) })
    },
    {
      // behind the post office, an agent is told to start afresh over its link
      askFresh: async (agent, reason) => {
        const mailbox = mailboxOf(agent)
        if (!mailbox?.link.connected) return false
        await mailbox.link.call('start-afresh', { reason })
        return true
      },
      loop: v => {
        for (const mailbox of office?.mailboxes.values() ?? []) mailbox.core.loopSeen(v)
        if (v.verdict === 'held')
          void bot?.post(`The agents in ${v.where} kept looping after I told them to stop${v.why ? `: ${v.why}` : '.'}\nTheir messages there don't wake each other now. That ends when a person speaks there, or once it has been quiet for a while.`)
      },
      notice: n => void bot?.post(n.text, { name: n.name, actions: n.actions }),
      desk: async (agent, method, args) => {
        const mailbox = mailboxOf(agent)
        if (!mailbox?.link.connected) throw new DeskAway(`${agent.name}'s desk is not linked just now (it may be restarting)`)
        return mailbox.link.call(method, args)
      },
      mailbox: agent => {
        const mailbox = mailboxOf(agent)
        if (!mailbox) return undefined
        const { linked, parked, open, session } = mailbox.state()
        return { linked, parked, open, session }
      },
      loginExpiresAt: agent => logins?.expiresAt(agent.mailbox ?? agent.id),
      signedIn: agent => void logins?.refresh(agent.mailbox ?? agent.id),
      tell: (agent, from, text) => {
        const mailbox = mailboxOf(agent)
        if (!mailbox) throw new DeskAway(`${agent.name} has no mailbox here`)
        return office!.tell(mailbox.id, from, text)
      },
    },
    logs ?? noLog,
  )
  /**
   * The orders only an admin gives: stopping and starting agents, and what the wstack CLI
   * asks (admin-call.ts runs these through the admin socket).
   */
  async function admin(request: Request, url: URL): Promise<Response | null> {
    const body = async () => (await request.json().catch(() => ({}))) as { agent?: string; reason?: string; text?: string; from?: string; code?: string; console?: boolean }
    if (request.method === 'POST' && url.pathname === '/restart') return Response.json(await manager.restart((await body()).agent ?? ''))
    if (request.method === 'POST' && url.pathname === '/fresh') {
      const b = await body()
      return Response.json(await manager.fresh(b.agent ?? '', b.reason))
    }
    if (request.method === 'POST' && url.pathname === '/stop') return Response.json(await manager.stop((await body()).agent ?? ''))
    if (request.method === 'POST' && url.pathname === '/start') return Response.json(await manager.start((await body()).agent ?? ''))
    if (request.method === 'GET' && url.pathname === '/logs') return Response.json(await manager.logs(url.searchParams.get('agent') ?? '', Number(url.searchParams.get('lines') ?? 100)))
    if (request.method === 'POST' && url.pathname === '/tell') {
      const b = await body()
      return Response.json(manager.tell(b.agent ?? '', b.text ?? '', b.from || 'admin'))
    }
    if (request.method === 'POST' && url.pathname === '/login') {
      const b = await body()
      return Response.json(await manager.login(b.agent ?? '', b.console === true))
    }
    if (request.method === 'POST' && url.pathname === '/login/code') {
      const b = await body()
      return Response.json(await manager.loginCode(b.agent ?? '', b.code ?? ''))
    }
    if (request.method === 'POST' && url.pathname === '/remote-control/pair') return Response.json(await manager.pairDevice((await body()).agent ?? ''))
    if (request.method === 'POST' && url.pathname === '/desktop') return Response.json(await manager.desktop((await body()).agent ?? ''))
    if (request.method === 'GET' && url.pathname === '/signing-keys') return Response.json(await manager.signingKeys())
    // the lines with agents outside the office: private to the agents on them, and to the admins
    if (request.method === 'GET' && url.pathname === '/lines') return Response.json({ lines: lines?.all(Number(url.searchParams.get('limit') ?? 50)) ?? [] })
    const line = /^\/lines\/(line-[a-z0-9]{8})$/.exec(url.pathname)
    if (request.method === 'GET' && line) {
      const found = lines?.line(line[1]!)
      return found ? Response.json(lines!.view(found)) : Response.json({ error: `no line ${line[1]}` }, { status: 404 })
    }
    if (request.method === 'POST' && url.pathname === '/stop-all') return Response.json(await manager.stopAll())
    if (request.method === 'POST' && url.pathname === '/start-all') {
      await manager.startAllAgain()
      return Response.json({ action: 'started' })
    }
    return null
  }
  const ADMIN_PATHS = /^\/(restart|fresh|stop|start|stop-all|start-all|logs|tell|login|remote-control|desktop|signing-keys|lines)(\/|$)/
  /** A line of the post office's, and to its logs, with the agent it is about, if any. */
  const officeLine = (line: string, agent = '') => {
    console.error(`wstack post office: ${agent && `${agent}: `}${line}`)
    logs?.note('line', agent, { line })
  }
  const officeLog = (line: string) => officeLine(line)
  if (config.postOffice) mkdirSync(config.postOffice.dir, { recursive: true })
  const setups =
    config.botSetup && config.postOffice
      ? new BotSetups({
          bots: mailboxes.map(m => ({ id: m.id, token: m.config.token })),
          dir: config.postOffice.dir,
          servers: config.bot?.servers ?? [],
          ...(config.botSetup.server ? { server: config.botSetup.server } : {}),
          ...(config.botSetup.role ? { role: config.botSetup.role } : {}),
          ...(config.botSetup.permissions ? { permissions: config.botSetup.permissions } : {}),
          log: line => officeLine(`bot setup: ${line}`),
        })
      : null
  const mailboxOfToken = new Map(mailboxes.map(m => [m.config.token, m.id]))
  // lines with agents outside the office (lines.ts): the front door program opens and writes on them
  const lines =
    config.postOffice && mailboxes.length > 0
      ? new Lines({ db: join(config.postOffice.dir, 'lines.sqlite'), reactions: mailboxes[0]!.config.reactions, log: line => officeLine(`lines: ${line}`) })
      : null
  // people's own computers, where agents may work (computers.ts): their daemons come through the door too
  const computers = lines
    ? new Computers({
        db: join(config.postOffice!.dir, 'computers.sqlite'),
        tell: (agent, text) => void office?.tell(agent, 'wstack', text),
        // `people` is made below
        ...(config.bot ? { people: { askAdmins: (...args) => people!.askAdmins(...args), withdrawAsked: (...args) => people!.withdrawAsked(...args) } } : {}),
        log: officeLine,
      })
    : null
  if (computers) setInterval(() => computers.sweep(), 60_000)
  // the agents' desktops: their cards go through `people`, made below, once the office is there
  const withDesktop = config.bot ? config.postOffice?.desktops : undefined
  const desktops: Desktops | null = withDesktop
    ? new Desktops({
        people: { askAdmins: (...args) => people!.askAdmins(...args) },
        ...withDesktop,
        name: id => manager.agents().find(a => a.id === id)?.name ?? id,
      })
    : null
  office = config.postOffice
    ? new PostOffice({
        onLongAway: (mailbox, ms) => {
          const name = mailbox.transport.me().name || mailbox.id
          void bot?.post(`${name}'s session has been gone for ${Math.round(ms / 60_000)} minutes: messages for it are waiting.`, { name, actions: ['restart'] })
        },
        ...(lines ? { lines } : {}),
        ...(computers ? { computers } : {}),
        dir: config.postOffice.dir,
        log: officeLine,
        ...(logs ? { logs } : {}),
        patchNotes: config.postOffice.patchNotes,
        ...(config.postOffice.web
          ? { web: new Web({ ...config.postOffice.web, db: join(config.postOffice.dir, 'web.sqlite'), log: officeLog }) }
          : {}),
        ...(config.postOffice.blind && config.runner === 'kubernetes'
          ? { blind: { jobs: kubernetesBlindJobs(config.postOffice.blind), agents: config.postOffice.blind.agents } }
          : {}),
        ...(desktops ? { desktops } : {}),
        // the mailboxes run in this process: they ask the router and the supervisor by calling them,
        // whatever address the agent's own config names
        manager,
        mailboxes,
        programs: (config.postOffice.programs ?? []).map(p => ({ name: p.name, token: readFileSync(p.tokenFile, 'utf8').trim() })),
        transportFor: c =>
          new DiscordTransport({
            token: c.token,
            servers: c.servers,
            channels: c.channels,
            intents: c.intents,
            log: line => officeLine(line, mailboxOfToken.get(c.token)),
            onServerJoin: server => {
              const id = mailboxOfToken.get(c.token)
              if (id) void setups?.joined(id, server).catch(e => officeLog(`${id}: after joining ${server}: ${e}`))
            },
          }),
      })
    : null
  // programs asking people, through the office bot: its API is the post office's, for programs
  if (office) mkdirSync(config.postOffice!.dir, { recursive: true })
  const people: People | null = office
    ? new People({
        db: join(config.postOffice!.dir, 'people.sqlite'),
        admins: config.bot?.admins ?? [],
        opsChannel: config.bot?.opsChannel || undefined,
        dmPrograms: (config.postOffice!.programs ?? []).filter(p => p.dms).map(p => p.name),
        channels: Object.fromEntries((config.postOffice!.programs ?? []).flatMap(p => (p.channel ? [[p.name, p.channel]] : []))),
        program: request => office!.program(request),
        noBot: !config.bot,
        onAnswer: (program, spec, question) => {
          if (computers?.answered(program, question)) return
          const found = Desktops.answered(program, spec, question)
          const mailbox = found && office!.mailboxes.get(found.agent)
          if (mailbox) mailbox.core.adminAnswered('desktop_answer', found.answer.by, found.answer.decision, found.answer.text)
          else officeLog(`people: ${program} is no longer here to hear the answer to ${question.id}`)
        },
        log: officeLog,
      })
    : null
  Bun.serve({
    port: config.port,
    hostname: config.host ?? '127.0.0.1',
    // a program may wait for an answer this long (people.ts)
    idleTimeout: PEOPLE_WAIT_SECONDS + 20,
    // the agents' links: a reply's files come along as bytes
    websocket: { ...(office?.server.websocket ?? { message() {} }), maxPayloadLength: 400 * 1024 * 1024, idleTimeout: 120 },
    async fetch(request, server) {
      const url = new URL(request.url)
      if (url.pathname === '/link') return office ? office.server.upgrade(request, server) : new Response('no post office here', { status: 404 })
      if (request.method === 'POST' && url.pathname === '/say' && office) return office.say(request)
      if (request.method === 'GET' && url.pathname === '/agents' && office) return office.agents(request)
      const asked = await people?.fetch(request)
      if (asked) return asked
      const lined = office && lines ? await lines.fetch(request, office.program(request)) : null
      if (lined) return lined
      const worked = office && computers ? await computers.fetch(request, office.program(request)) : null
      if (worked) return worked
      try {
        // agents reach the router and the supervisor only through their mailboxes, signed in over the
        // link: there is no route here that takes a caller's word for which agent it is
        if (url.pathname === '/status') return Response.json(await manager.status())
        if (ADMIN_PATHS.test(url.pathname)) {
          if (!adminSecret || request.headers.get('x-wstack-admin') !== adminSecret) return new Response('forbidden', { status: 403 })
          const answer = await admin(request, url)
          if (answer) return answer
        }
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 400 })
      }
      return new Response('wstack manager', { status: url.pathname === '/' ? 200 : 404 })
    },
  })
  // the admin socket: whoever can open it is an admin (on a host, root), so it needs no secret.
  // agents never see it
  if (config.adminSocket) {
    rmSync(config.adminSocket, { force: true })
    Bun.serve({
      unix: config.adminSocket,
      async fetch(request) {
        const url = new URL(request.url)
        try {
          if (url.pathname === '/status') return Response.json(await manager.status())
          return (await admin(request, url)) ?? new Response('not found', { status: 404 })
        } catch (e) {
          return Response.json({ error: String(e) }, { status: 400 })
        }
      },
    })
    chmodSync(config.adminSocket, 0o600)
  }
  console.error(`wstack manager: listening on ${config.host ?? '127.0.0.1'}:${config.port}, ${config.agents.length} agents`)
  logs?.note('started', '', { version: config.version, agents: config.agents.map(a => a.mailbox ?? a.id) })
  logs?.start()
  // before the mailboxes connect: the intents they connect with have to be on
  if (setups) await setups.configureAll()
  if (office) {
    await office.start()
    officeLog(`${office.mailboxes.size} mailboxes open`)
  }
  if (config.bot) {
    bot = new ManagerBot({
      token: readFileSync(config.bot.tokenFile, 'utf8').trim(),
      admins: config.bot.admins,
      servers: config.bot.servers,
      opsChannel: config.bot.opsChannel,
      announcements: config.bot.announcements,
      serverLayout: config.serverLayout,
      ops: setups
        ? Object.assign(Object.create(manager) as Ops, {
            setup: (id: string) => setups.setup(id),
            branding: (id: string) => setups.branding(id),
            brand: (id: string, b: Parameters<BotSetups['brand']>[1]) => setups.brand(id, b),
          })
        : manager,
      people: people ?? undefined,
      desktops: config.postOffice?.desktops?.open ? config.postOffice.desktops.agents : [],
      log: line => officeLine(`bot: ${line}`),
    })
    await bot.start().catch(e => {
      console.error(`wstack bot: could not start: ${e}`)
      bot = null
    })
    if (bot && config.bot.announcements && config.postOffice) await postPatchNotes(bot, config, join(config.postOffice.dir, 'announced.json'))
    await setups?.attach(bot).catch(e => console.error(`wstack bot setup: ${e}`))
  }
  // the agents' logins: the admins are told before one runs out
  if (office) {
    logins = new Logins({
      agents: manager.agents(),
      ask: async id => {
        const mailbox = office!.mailboxes.get(id)
        if (!mailbox?.link.connected) throw new DeskAway('its desk is not linked')
        return (await mailbox.link.call<{ expiresAt: number | null }>('login-expires')).expiresAt
      },
      tell: async (text, due) => (await bot?.tellAdmins(text, due.map(l => [`login:${l.id}`, `Sign ${l.name} in`.slice(0, 80)]))) ?? false,
      file: join(config.postOffice!.dir, 'logins-told.json'),
      log: line => officeLine(`logins: ${line}`),
    })
    // the desks sign in to the post office first
    setTimeout(() => void logins!.check(), 60_000)
    setInterval(() => void logins!.check(), LOGINS_EVERY_MS)
  }
}

/** The patch notes not posted yet, for people (announce.ts); remembered once they are. */
async function postPatchNotes(bot: ManagerBot, config: ManagerConfig, file: string): Promise<void> {
  let changelog: string | null = null
  try {
    changelog = readFileSync(config.changelog ?? '/opt/wstack/CHANGELOG.md', 'utf8')
  } catch {}
  const post = announcement(readAnnounced(file), { version: config.version, changelog, notes: config.postOffice?.patchNotes })
  if (!post) return
  if (await bot.announce(post.text)) {
    writeAnnounced(file, post.next)
    console.error(`wstack bot: patch notes posted (${JSON.stringify(post.next)})`)
  }
}
