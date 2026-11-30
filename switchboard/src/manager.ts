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

import { appendFileSync, readFileSync } from 'fs'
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
}

export type Report = { agent: string; event: 'failed' | 'waiting' | 'started'; error?: string }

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

export function createManager(config: ManagerConfig, runner: Runner = tmuxRunner, log: (entry: Record<string, unknown>) => void = () => {}) {
  const router = createRouter(config)
  const freshStarts = new Map<string, number[]>()
  const last = new Map<string, Report & { at: number }>()
  const restarting = new Set<string>()

  async function freshStart(agent: ManagedAgent, reason: string): Promise<void> {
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
      await runner.start(agent, true, reason)
    } finally {
      restarting.delete(agent.id)
    }
  }

  return {
    select: (request: SelectRequest) => router.ask(request),
    pass: (request: PassRequest) => router.pass(request),
    handovers: (agent: string) => router.handovers(agent),

    /** What an agent's harness tells the manager about its session. */
    async report(report: Report): Promise<{ action: string }> {
      const agent = config.agents.find(a => a.id === report.agent)
      if (!agent) return { action: 'unknown agent' }
      last.set(agent.id, { ...report, at: Date.now() })
      log({ ...report, agent: agent.name })
      if (report.event === 'failed' && curedByFreshStart(report.error)) {
        void freshStart(agent, 'a message was refused by the model').catch(e => log({ agent: agent.name, error: String(e) }))
        return { action: 'fresh start' }
      }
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
      const agent = config.agents.find(a => a.name === name || a.id === name)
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
  const manager = createManager(config, runner, entry => {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
    console.error(`switchboard manager: ${line}`)
    if (logFile) appendFileSync(logFile, line + '\n')
  })
  Bun.serve({
    port: config.port,
    hostname: config.host ?? '127.0.0.1',
    // a message's files, when a harness is asked for them: ten of 25 MB, base64
    maxRequestBodySize: 400 * 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url)
      try {
        if (request.method === 'POST' && url.pathname === '/select') return Response.json(await manager.select((await request.json()) as SelectRequest))
        if (request.method === 'POST' && url.pathname === '/pass') return Response.json(await manager.pass((await request.json()) as PassRequest))
        if (url.pathname === '/handovers') return Response.json(manager.handovers(url.searchParams.get('agent') ?? ''))
        if (request.method === 'POST' && url.pathname === '/report') return Response.json(await manager.report((await request.json()) as Report))
        if (url.pathname === '/status') return Response.json(await manager.status())
        if (request.method === 'POST' && (url.pathname === '/restart' || url.pathname === '/stop-all' || url.pathname === '/start-all')) {
          if (!adminSecret || request.headers.get('x-switchboard-admin') !== adminSecret) return new Response('forbidden', { status: 403 })
          if (url.pathname === '/restart') return Response.json(await manager.restart(((await request.json()) as { agent: string }).agent))
          if (url.pathname === '/stop-all') return Response.json(await manager.stopAll())
          await manager.startAllAgain()
          return Response.json({ action: 'started' })
        }
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 400 })
      }
      return new Response('switchboard manager', { status: url.pathname === '/' ? 200 : 404 })
    },
  })
  console.error(`switchboard manager: listening on ${config.host ?? '127.0.0.1'}:${config.port}, ${config.agents.length} agents`)
  if (process.argv.includes('--start-all')) await manager.startAll()
}
