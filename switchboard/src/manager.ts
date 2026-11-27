#!/usr/bin/env bun
/**
 * The manager: one service for a group of agents, doing what no agent can do from inside its
 * own session. It is meant to grow into a management container that sits beside the agents'
 * containers; for now it does two things.
 *
 * - Routing: deciding which agents are woken for a message that names nobody (router.ts).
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
import { createRouter, type RouterAgent, type RouterConfig, type SelectRequest } from './router.ts'

export type ManagedAgent = RouterAgent & {
  /** The tmux session the agent runs in. */
  session: string
  /** The shell command that starts the agent picking up its last conversation. */
  start: string
  /** The shell command that starts it with a new conversation. */
  startFresh: string
}

export type ManagerConfig = Omit<RouterConfig, 'agents'> & {
  agents: ManagedAgent[]
  /** Most fresh starts of one agent per hour, so one bad message cannot restart it forever. */
  maxFreshStartsPerHour?: number
}

export type Report = { agent: string; event: 'failed' | 'waiting' | 'started'; error?: string }

/** Starts and stops agent sessions. Today in tmux; a container runtime would be another of these. */
export interface Runner {
  running(agent: ManagedAgent): Promise<boolean>
  start(agent: ManagedAgent, fresh: boolean, reason?: string): Promise<void>
}

async function sh(...argv: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  return { code: await proc.exited, out }
}

export const tmuxRunner: Runner = {
  async running(agent) {
    return (await sh('tmux', 'has-session', '-t', agent.session)).code === 0
  },
  async start(agent, fresh, reason) {
    await sh('tmux', 'kill-session', '-t', agent.session)
    // a refused request ends the turn with an error instead of opening a dialog nobody would
    // answer; and a fresh session is told why it is fresh, so it can say so
    const env = ['CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1']
    if (fresh) env.push(`SWITCHBOARD_FRESH_START=${Date.now()}:${(reason ?? 'restart').replace(/[^\w ,.-]/g, ' ')}`)
    const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
    // the start command may be a line of shell (a cd, then the program), so it is given to a shell
    const command = `env ${env.map(quote).join(' ')} sh -c ${quote(fresh ? agent.startFresh : agent.start)}; sleep 120`
    await sh('tmux', 'new-session', '-d', '-s', agent.session, '-x', '170', '-y', '50', command)
    // Claude Code asks for a confirmation before loading a channel that is not on its approved
    // list. Nobody is at the terminal, so the manager gives it
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(1000)
      const pane = (await sh('tmux', 'capture-pane', '-p', '-t', agent.session)).out
      if (pane.includes('local development')) {
        await sh('tmux', 'send-keys', '-t', agent.session, 'Enter')
        return
      }
      if (pane.includes('bypass permissions on') || pane.includes('? for shortcuts')) return
    }
  },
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
    select: (request: SelectRequest) => router.select(request),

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
  const config = { port: 8765, model: 'haiku', ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<ManagerConfig>) } as ManagerConfig
  const logFile = config.log?.replace(/decisions\.jsonl$/, 'manager.jsonl')
  const manager = createManager(config, tmuxRunner, entry => {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
    console.error(`switchboard manager: ${line}`)
    if (logFile) appendFileSync(logFile, line + '\n')
  })
  Bun.serve({
    port: config.port,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url)
      try {
        if (request.method === 'POST' && url.pathname === '/select') return Response.json(await manager.select((await request.json()) as SelectRequest))
        if (request.method === 'POST' && url.pathname === '/report') return Response.json(await manager.report((await request.json()) as Report))
        if (url.pathname === '/status') return Response.json(await manager.status())
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 400 })
      }
      return new Response('switchboard manager', { status: url.pathname === '/' ? 200 : 404 })
    },
  })
  console.error(`switchboard manager: listening on 127.0.0.1:${config.port}, ${config.agents.length} agents`)
  if (process.argv.includes('--start-all')) await manager.startAll()
}
