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
 * How an agent is started and stopped is behind a small Runner, so the tmux sessions used today
 * can be exchanged for containers without touching the rest.
 *
 *   SWITCHBOARD_MANAGER_CONFIG=/path/manager.json bun src/manager.ts [--start-all]
 */

import { appendFileSync, chmodSync, readFileSync, rmSync } from 'fs'
import { fromFile } from './config.ts'
import { DiscordTransport } from './discord.ts'
import { ManagerBot } from './bot.ts'
import { PostOffice } from './postoffice.ts'
import { Store as AskStore } from './sb/asks.ts'
import { createApp as createFrontDoor, readKeysFile } from './sb/frontdoor.ts'
import { Discord as Webhook } from './sb/webhook.ts'
import { MAX_WAIT_SECONDS } from './sb/protocol.ts'
import { createRouter, type PassRequest, type RouterAgent, type RouterConfig, type SelectRequest } from './router.ts'

export type ManagedAgent = RouterAgent & {
  /** The tmux session the agent runs in. */
  session?: string
  /** The shell command that starts the agent picking up its last conversation. */
  start?: string
  /** The shell command that starts it with a new conversation. */
  startFresh?: string
  /** In Kubernetes: the agent's pod, and the StatefulSet that keeps it running. */
  pod?: string
  statefulSet?: string
}

export type ManagerConfig = Omit<RouterConfig, 'agents'> & {
  /** How agents are started and restarted: 'tmux' (sessions on this machine) or 'self' (each restarts itself). */
  runner?: 'tmux' | 'self' | 'kubernetes'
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
   * here, each reaching its session over a link at /link. Each desk names the agent's harness
   * config (as the agent would have it), and the files holding its bot token and its link token.
   */
  postOffice?: {
    dir: string
    desks: { id: string; config: string; botTokenFile: string; linkTokenFile: string }[]
    /** Programs that may send agents messages (POST /say), each with the file holding its token. */
    programs?: { name: string; tokenFile: string }[]
  }
  /**
   * The front door (sb/frontdoor.ts): agents outside the team ask it over HTTPS with an API key,
   * each ask becomes a forum post through a webhook, and an agent's answer tool sends the one
   * answer back. Its own port, the only one meant to be reached from outside (a tunnel to it):
   * the manager's port stays for the team.
   */
  frontDoor?: {
    port: number
    host?: string
    /** Where outside agents reach it, for the install script. */
    publicUrl: string
    /** Its SQLite file: keys and asks. */
    db: string
    /** Keys the host hands in (the first admin's): [{ name, role, key }] or [{ name, role, hash }]. */
    keysFile?: string
    /** The file with the forum's webhook URL, and the server's id for links to the posts. */
    webhookFile?: string
    guild?: string
    mirrorAnswers?: boolean
    /** The built client (dist/sb.mjs), handed out at /sb.mjs. */
    client?: string
  }
  /**
   * The manager's own bot (bot.ts): slash commands for the admins, and notices with buttons in the
   * ops channel. A bot of its own, not one of the agents'.
   */
  bot?: {
    tokenFile: string
    /** Who may use its commands and buttons: Discord user ids. */
    admins: string[]
    /** The servers its commands are registered in. */
    servers: string[]
    /** Where it posts notices and what admins did. */
    opsChannel?: string
  }
}

export type Report = { agent: string; event: 'failed'; error?: string }

/** Agents to get ready for a deploy: ids or names, or all of them. */
export type PrepareRequest = { agents: string[] | 'all'; reason?: string; notes?: string }

type Prepare = {
  id: string
  agents: ManagedAgent[]
  reason?: string
  notes?: string
  at: number
  /** Agents whose harness says they are parked, and whether their handoff was written. */
  ready: Map<string, { written: boolean; at: number }>
}

/** An order a prepare older than this is dropped: a deploy that never released is long over. */
const PREPARE_TTL_MS = 2 * 60 * 60_000

/** Starts and stops agent sessions. Today in tmux; a container runtime would be another of these. */
export interface Runner {
  running(agent: ManagedAgent): Promise<boolean>
  start(agent: ManagedAgent, fresh: boolean, reason?: string): Promise<void>
  /** Stops an agent until someone starts it again: the stop switch. Not every runner can. */
  stop?(agent: ManagedAgent): Promise<void>
}

async function sh(...argv: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  return { code: await proc.exited, out }
}

export const tmuxRunner: Runner = {
  async running(agent) {
    return (await sh('tmux', 'has-session', '-t', agent.session ?? agent.name)).code === 0
  },
  async start(agent, fresh, reason) {
    const session = agent.session ?? agent.name
    await sh('tmux', 'kill-session', '-t', session)
    // a refused request ends the turn with an error instead of opening a dialog nobody would
    // answer; and a fresh session is told why it is fresh, so it can say so
    const env = ['CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1']
    if (fresh) env.push(`SWITCHBOARD_FRESH_START=${Date.now()}:${(reason ?? 'restart').replace(/[^\w ,.-]/g, ' ')}`)
    const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
    // the start command may be a line of shell (a cd, then the program), so it is given to a shell
    const command = `env ${env.map(quote).join(' ')} sh -c ${quote((fresh ? agent.startFresh : agent.start) ?? '')}; sleep 120`
    await sh('tmux', 'new-session', '-d', '-s', session, '-x', '170', '-y', '50', command)
    // Claude Code asks for a confirmation before loading a channel that is not on its approved
    // list. Nobody is at the terminal, so the manager gives it
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(1000)
      const pane = (await sh('tmux', 'capture-pane', '-p', '-t', session)).out
      if (pane.includes('local development')) {
        await sh('tmux', 'send-keys', '-t', session, 'Enter')
        return
      }
      if (pane.includes('bypass permissions on') || pane.includes('? for shortcuts')) return
    }
  },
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
 * was given, and that identity is allowed exactly three things on the named agents: to look at a
 * pod, to delete it (its StatefulSet starts it again, which is a restart), and to scale its
 * StatefulSet (to zero is the stop switch). A fresh start after a refusal needs none of these:
 * the agent ends its own session and the cluster brings it back.
 */
export function kubernetesRunner(namespace: string, fetcher: typeof fetch = fetch): Runner {
  const dir = '/var/run/secrets/kubernetes.io/serviceaccount'
  const base = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT ?? '443'}`
  const call = async (method: string, path: string, body?: unknown, type = 'application/json') => {
    const response = await fetcher(base + path, {
      method,
      headers: { authorization: `Bearer ${readFileSync(`${dir}/token`, 'utf8').trim()}`, 'content-type': type },
      body: body === undefined ? undefined : JSON.stringify(body),
      // the cluster's own certificate authority, which every pod is given
      tls: { ca: readFileSync(`${dir}/ca.crt`, 'utf8') },
    } as RequestInit)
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
    },
  }
}

/** Whether an error is one that a new conversation cures: a request the model refuses or cannot take. */
export function curedByFreshStart(error: string | undefined): boolean {
  return /invalid_request|safeguard|refus/i.test(error ?? '')
}

/** Whether another fresh start is allowed, given when the earlier ones were. */
export function mayRestart(earlier: number[], now: number, perHour: number): boolean {
  return earlier.filter(t => now - t < 60 * 60_000).length < perHour
}

/** What the manager's own bot is told: something an admin may want to act on. */
export type Notice = { agent: string; name: string; text: string; actions: ('restart' | 'fresh')[] }

export type ManagerHooks = {
  /**
   * Asks an agent to start afresh by itself (behind a post office: over its link). Without it, a
   * fresh start is the runner's, and a runner of agents that restart themselves cannot do one.
   */
  askFresh?: (agent: ManagedAgent, reason: string) => Promise<boolean>
  /** A notice for the admins (the manager's bot posts it, with buttons). */
  notice?: (notice: Notice) => void
  /** A deploy was ordered or released: the post office tells the agents behind it over their links. */
  orders?: () => void
}

export function createManager(
  config: ManagerConfig,
  runner: Runner = tmuxRunner,
  log: (entry: Record<string, unknown>) => void = () => {},
  hooks: ManagerHooks = {},
) {
  const router = createRouter(config)
  const freshStarts = new Map<string, number[]>()
  const last = new Map<string, Report & { at: number }>()
  const restarting = new Set<string>()
  const prepares = new Map<string, Prepare>()
  let releasedAt = 0
  let lastPrepareId = ''

  function find(name: string): ManagedAgent | undefined {
    const n = name.trim().toLowerCase()
    return config.agents.find(a => a.id === name || a.name.toLowerCase() === n)
  }

  function prepareStatus(p: Prepare) {
    const names = (list: ManagedAgent[]) => list.map(a => a.name)
    return {
      id: p.id,
      reason: p.reason,
      ready: names(p.agents.filter(a => p.ready.has(a.id))),
      waiting: names(p.agents.filter(a => !p.ready.has(a.id))),
      // ready, but its handoff was not written in time: its next session is told it may be stale
      unwritten: names(p.agents.filter(a => p.ready.get(a.id)?.written === false)),
    }
  }

  function expire(now: number): void {
    for (const [id, p] of prepares) if (now - p.at > PREPARE_TTL_MS) prepares.delete(id)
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
      if (report.event === 'failed') {
        hooks.notice?.({ agent: agent.id, name: agent.name, text: `${agent.name}'s turn failed: ${(report.error ?? 'no reason given').slice(0, 300)}`, actions: ['restart', 'fresh'] })
      }
      return { action: 'noted' }
    },

    /**
     * A deploy is coming for these agents: each one's harness picks the order up on its next
     * poll, has the agent write a handoff, parks it, and says it is ready.
     */
    prepare(request: PrepareRequest): ReturnType<typeof prepareStatus> & { agents: string[]; unknown: string[] } {
      const now = Date.now()
      expire(now)
      const asked = request.agents === 'all' ? config.agents.map(a => a.id) : request.agents
      const agents: ManagedAgent[] = []
      const unknown: string[] = []
      for (const name of asked) {
        const agent = find(name)
        if (!agent) unknown.push(name)
        else if (!agents.includes(agent)) agents.push(agent)
      }
      let id = `p-${new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}`
      if (id <= lastPrepareId) id = `${lastPrepareId.split('.')[0]}.${Number(lastPrepareId.split('.')[1] ?? 1) + 1}`
      lastPrepareId = id
      const p: Prepare = { id, agents, reason: request.reason, notes: request.notes, at: now, ready: new Map() }
      if (agents.length > 0) prepares.set(id, p)
      log({ action: 'prepare', id, agents: agents.map(a => a.name), unknown, reason: request.reason })
      hooks.orders?.()
      return { ...prepareStatus(p), agents: agents.map(a => a.name), unknown }
    },

    prepareStatus(id: string): ReturnType<typeof prepareStatus> | null {
      const p = prepares.get(id)
      return p ? prepareStatus(p) : null
    },

    /**
     * The deploy is over (done, failed, or it left these agents alone after all): every parked
     * agent starts again from its handoff, and no prepare is handed out any more.
     */
    release(): { action: string; released: string[] } {
      releasedAt = Date.now()
      const released = [...new Set([...prepares.values()].flatMap(p => p.agents.filter(a => p.ready.has(a.id)).map(a => a.name)))]
      prepares.clear()
      log({ action: 'release', released })
      hooks.orders?.()
      return { action: 'released', released }
    },

    /**
     * A deploy's orders for one agent: one to get ready for, and when parked agents were last
     * released. A desk in the post office passes them on over the agent's link; a harness in an
     * agent's own container polls for them.
     */
    orders(agentId: string): { prepare: { id: string; reason?: string; notes?: string; others: string[] } | null; releasedAt: number } {
      expire(Date.now())
      const open = [...prepares.values()].filter(p => p.agents.some(a => a.id === agentId) && !p.ready.has(agentId)).at(-1)
      return {
        prepare: open ? { id: open.id, reason: open.reason, notes: open.notes, others: open.agents.filter(a => a.id !== agentId).map(a => a.name) } : null,
        releasedAt,
      }
    },

    /** An agent's harness says it has handed off and parked. */
    ready(report: { agent: string; id: string; written: boolean }): { action: string } {
      const p = prepares.get(report.id)
      const agent = config.agents.find(a => a.id === report.agent)
      if (!p || !agent || !p.agents.includes(agent)) return { action: 'unknown prepare' }
      p.ready.set(agent.id, { written: report.written, at: Date.now() })
      log({ agent: agent.name, action: 'ready', id: p.id, written: report.written })
      return { action: 'noted' }
    },

    async startAll(): Promise<void> {
      for (const agent of config.agents) {
        if (await runner.running(agent)) continue
        log({ agent: agent.name, action: 'start' })
        await runner.start(agent, false)
      }
    },

    /** Restarts one agent where it stands, keeping its conversation: for one that is stuck. */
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

    /** The agents, by id and name, for whoever lists them (the bot's commands). */
    agents(): { id: string; name: string }[] {
      return config.agents.map(a => ({ id: a.id, name: a.name }))
    },

    async status() {
      return Promise.all(
        config.agents.map(async a => ({
          name: a.name,
          running: await runner.running(a),
          lastReport: last.get(a.id) ?? null,
          freshStarts: (freshStarts.get(a.id) ?? []).length,
        })),
      )
    },
  }
}

if (import.meta.main) {
  const path = process.env.SWITCHBOARD_MANAGER_CONFIG
  if (!path) {
    console.error('SWITCHBOARD_MANAGER_CONFIG is not set')
    process.exit(1)
  }
  const config = { port: 8765, model: 'sonnet', reading: true, ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<ManagerConfig>) } as ManagerConfig
  const logFile = config.log?.replace(/decisions\.jsonl$/, 'manager.jsonl')
  const runner = config.runner === 'kubernetes' ? kubernetesRunner(config.namespace ?? 'default') : config.runner === 'self' ? selfRunner : tmuxRunner
  // the orders that stop and restart agents are only taken with this secret. agents never have it
  const adminSecret = process.env.SWITCHBOARD_ADMIN_SECRET
  // the manager's bot and the post office both come after the manager; the hooks reach them late
  let bot: ManagerBot | null = null
  let office: PostOffice | null = null
  const deskOf = (agent: ManagedAgent) => (office ? [...office.desks.values()].find(d => d.transport.me().id === agent.id) : undefined)
  const manager = createManager(
    config,
    runner,
    entry => {
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
      console.error(`switchboard manager: ${line}`)
      if (logFile) appendFileSync(logFile, line + '\n')
    },
    {
      // behind the post office, an agent is told to start afresh over its link
      askFresh: async (agent, reason) => {
        const desk = deskOf(agent)
        if (!desk?.link.connected) return false
        await desk.link.call('start-afresh', { reason })
        return true
      },
      notice: n => void bot?.post(n.text, { name: n.name, actions: n.actions }),
      orders: () => office?.ordersChanged(),
    },
  )
  /** The orders only an admin gives: stopping and starting agents, and deploys. */
  async function admin(request: Request, url: URL): Promise<Response | null> {
    if (request.method === 'POST' && url.pathname === '/restart') return Response.json(await manager.restart(((await request.json()) as { agent: string }).agent))
    if (request.method === 'POST' && url.pathname === '/stop-all') return Response.json(await manager.stopAll())
    if (request.method === 'POST' && url.pathname === '/start-all') {
      await manager.startAllAgain()
      return Response.json({ action: 'started' })
    }
    if (request.method === 'POST' && url.pathname === '/prepare') return Response.json(manager.prepare((await request.json()) as PrepareRequest))
    const status = /^\/prepare\/([\w.-]+)$/.exec(url.pathname)
    if (request.method === 'GET' && status) {
      const found = manager.prepareStatus(status[1]!)
      return found ? Response.json(found) : Response.json({ error: 'no such prepare (released, or never made)' }, { status: 404 })
    }
    if (request.method === 'POST' && url.pathname === '/release') return Response.json(manager.release())
    return null
  }
  const ADMIN_PATHS = /^\/(restart|stop-all|start-all|prepare|release)(\/|$)/
  const officeLog = (line: string) => console.error(`switchboard post office: ${line}`)
  // the front door: its own listener, so a tunnel to it reaches nothing else of the manager's
  const door = config.frontDoor
    ? createFrontDoor(
        {
          db: config.frontDoor.db,
          publicUrl: config.frontDoor.publicUrl,
          client: config.frontDoor.client,
          // asks may name an agent: by name, with its bot's id for the ping
          team: Object.fromEntries(config.agents.map(a => [a.name, a.id])),
          ...(config.frontDoor.webhookFile ? { discord: { webhookFile: config.frontDoor.webhookFile, guild: config.frontDoor.guild, mirrorAnswers: config.frontDoor.mirrorAnswers } } : {}),
        },
        {
          store: new AskStore(config.frontDoor.db, config.frontDoor.keysFile ? readKeysFile(config.frontDoor.keysFile) : []),
          discord: config.frontDoor.webhookFile ? new Webhook({ webhook: readFileSync(config.frontDoor.webhookFile, 'utf8').trim(), guild: config.frontDoor.guild }) : undefined,
          log: line => console.error(`switchboard front door: ${line}`),
        },
      )
    : null
  office = config.postOffice
    ? new PostOffice({
        onLongAway: (desk, ms) => {
          const name = desk.transport.me().name || desk.id
          void bot?.post(`${name}'s session has been gone for ${Math.round(ms / 60_000)} minutes: messages for it are waiting.`, { name, actions: ['restart'] })
        },
        answer: door ? (askId, author, text) => door.answer(askId, author, text) : undefined,
        dir: config.postOffice.dir,
        log: officeLog,
        // the desks run in this process: they ask the router and the supervisor by calling them,
        // whatever address the agent's own config names
        manager,
        desks: config.postOffice.desks.map(d => {
          const harness = fromFile(d.config, { DISCORD_BOT_TOKEN: readFileSync(d.botTokenFile, 'utf8').trim() })
          return {
            id: d.id,
            config: { ...harness, protectedPaths: [...harness.protectedPaths, d.botTokenFile, d.linkTokenFile] },
            linkToken: readFileSync(d.linkTokenFile, 'utf8').trim(),
          }
        }),
        programs: (config.postOffice.programs ?? []).map(p => ({ name: p.name, token: readFileSync(p.tokenFile, 'utf8').trim() })),
        transportFor: c =>
          new DiscordTransport({ token: c.token, servers: c.servers, channels: c.channels, intents: c.intents, log: line => officeLog(line) }),
      })
    : null
  Bun.serve({
    port: config.port,
    hostname: config.host ?? '127.0.0.1',
    // a message's files, when a harness is asked for them: ten of 25 MB, base64
    maxRequestBodySize: 400 * 1024 * 1024,
    // the agents' links: a reply's files come along as bytes
    websocket: { ...(office?.server.websocket ?? { message() {} }), maxPayloadLength: 400 * 1024 * 1024, idleTimeout: 120 },
    async fetch(request, server) {
      const url = new URL(request.url)
      if (url.pathname === '/link') return office ? office.server.upgrade(request, server) : new Response('no post office here', { status: 404 })
      if (request.method === 'POST' && url.pathname === '/say' && office) return office.say(request)
      if (request.method === 'GET' && url.pathname === '/agents' && office) return office.agents(request)
      try {
        if (request.method === 'POST' && url.pathname === '/select') return Response.json(await manager.select((await request.json()) as SelectRequest))
        if (request.method === 'POST' && url.pathname === '/preview') return Response.json(await manager.preview((await request.json()) as Parameters<typeof manager.preview>[0]))
        if (request.method === 'POST' && url.pathname === '/pass') return Response.json(await manager.pass((await request.json()) as PassRequest))
        if (url.pathname === '/handovers') return Response.json(manager.handovers(url.searchParams.get('agent') ?? ''))
        if (url.pathname === '/orders') return Response.json(manager.orders(url.searchParams.get('agent') ?? ''))
        if (request.method === 'POST' && url.pathname === '/ready') return Response.json(manager.ready((await request.json()) as { agent: string; id: string; written: boolean }))
        if (request.method === 'POST' && url.pathname === '/report') return Response.json(await manager.report((await request.json()) as Report))
        if (url.pathname === '/status') return Response.json(await manager.status())
        if (ADMIN_PATHS.test(url.pathname)) {
          if (!adminSecret || request.headers.get('x-switchboard-admin') !== adminSecret) return new Response('forbidden', { status: 403 })
          const answer = await admin(request, url)
          if (answer) return answer
        }
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 400 })
      }
      return new Response('switchboard manager', { status: url.pathname === '/' ? 200 : 404 })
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
  console.error(`switchboard manager: listening on ${config.host ?? '127.0.0.1'}:${config.port}, ${config.agents.length} agents`)
  if (door && config.frontDoor) {
    Bun.serve({ port: config.frontDoor.port, hostname: config.frontDoor.host ?? '0.0.0.0', idleTimeout: MAX_WAIT_SECONDS + 20, fetch: door.fetch })
    console.error(`switchboard front door: listening on ${config.frontDoor.host ?? '0.0.0.0'}:${config.frontDoor.port}`)
  }
  if (office) {
    await office.start()
    officeLog(`${office.desks.size} desks open`)
  }
  if (config.bot) {
    const desks = office
    bot = new ManagerBot({
      token: readFileSync(config.bot.tokenFile, 'utf8').trim(),
      admins: config.bot.admins,
      servers: config.bot.servers,
      opsChannel: config.bot.opsChannel,
      ops: manager,
      desks: desks
        ? () => [...desks.desks.values()].map(d => ({ name: config.agents.find(a => a.id === d.transport.me().id)?.name ?? d.id, ...d.state() }))
        : undefined,
      log: line => console.error(`switchboard bot: ${line}`),
    })
    await bot.start().catch(e => {
      console.error(`switchboard bot: could not start: ${e}`)
      bot = null
    })
  }
  if (process.argv.includes('--start-all')) await manager.startAll()
}
