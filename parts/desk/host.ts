#!/usr/bin/env bun
/**
 * The desk: the host of an agent's headless session. The harness that runs it is Claude Code
 * (claude.ts) or Codex (codex/codex.ts, with WSTACK_HARNESS=codex), behind the interface in
 * harness.ts. The desk owns the session's input and reads what the session reports, so its state
 * is known. See session-host.ts for the session side.
 *
 * The office's side (Discord, the record, the rules for what reaches the agent) runs in the post office
 * (postoffice.ts), and this process holds no Discord token. It signs in to the post office over
 * its link (config.postOffice), which hands it messages and runs its tool calls, and it keeps only
 * the session (linked.ts).
 *
 * Programs on the same machine (watchers, start scripts) reach the session through a local
 * socket, with say.ts.
 *
 * SIGTERM (the pod is being stopped: an upgrade, a restart, a node going down) ends the desk the
 * way a handoff does: nothing new is handed over (the post office keeps it for the next pod), the
 * turn running finishes, the agent writes its handoff, and the process exits. The pod's grace
 * period, WSTACK_SHUTDOWN_SECONDS, bounds it all.
 *
 * A handoff ends this process with RESTART, and the entrypoint starts it again in the same container
 * (restart.ts).
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { configProblems, loadConfig } from '@wstack/common/config.ts'
import { BLIND_TOOL_DEFS, BLIND_TOOLS, BlindDesk } from './blind.ts'
import { claude } from './claude.ts'
import { codex } from './codex/codex.ts'
import { diskReader } from './disk.ts'
import { loadExtras, withSecrets } from './extras.ts'
import { type Harness, type HarnessSession, permissionsOf } from './harness.ts'
import { Handoff } from './handoff.ts'
import { linkedSide, type Side } from './linked.ts'
import { markPlannedExit, startNotices } from './notices.ts'
import { PermissionTries, retriesOf } from './permission-tries.ts'
import { enableRemoteControl } from './remote-control.ts'
import { childrenOf, ended, harnessRuns, KEPT_RUNNING, RESTART } from './restart.ts'
import { channelTag, SessionHost } from './session-host.ts'
import { LogShipper, logsConfig } from './ship-logs.ts'
import { storedUsage, UsageWatch } from './usage.ts'
import { Store } from '@wstack/common/store.ts'

let connected = false
const log = (line: string) => {
  if (line.startsWith('connected as') || line.startsWith('signed in to the post office')) connected = true
  process.stderr.write(`wstack host: ${line}\n`)
}
process.on('unhandledRejection', e => log(`unhandled rejection: ${e}`))
process.on('uncaughtException', e => log(`uncaught exception: ${e}`))

const config = loadConfig()
const problems = configProblems(config)
for (const problem of problems) log(problem)
if (!config.postOffice) log('no post office: an agent signs in to one ("postOffice" in the config)')
if (!config.postOffice || !config.linkToken) process.exit(1)

// the session's own facts (its timers, Remote Control's session)
const store = new Store(join(config.stateDir, 'record.sqlite'))
let session: HarnessSession | null = null
/** The pod is shutting down (SIGTERM): nothing new is handed to the session. */
let stopping = false
/** A handoff is written: this process is ending, for the next session. */
let restarting = false
/** The pod's grace period after SIGTERM, which the handoff has to fit in (the chart sets it). */
const SHUTDOWN_MS = Number(process.env.WSTACK_SHUTDOWN_SECONDS || 1260) * 1000

function startAfresh(reason: string): void {
  log(`starting afresh: ${reason}`)
  writeFileSync(join(config.stateDir, 'fresh-start'), reason.replace(/[^\w ,.-]/g, ' '))
  markPlannedExit(config.stateDir)
  setTimeout(() => process.exit(0), 4000)
}

/** Hands a delivery to the session, unless this process is ending (it then waits for the next). */
function deliver(notification: Parameters<SessionHost['deliver']>[0]): boolean {
  if (stopping || restarting) {
    log(`${stopping ? 'shutting down' : 'restarting'}: not handing over ${notification.meta.kind ?? 'message'} ${notification.meta.message_id ?? ''}`)
    return false
  }
  const uuid = host.deliver(notification)
  log(`handed over ${notification.meta.kind ?? 'message'} ${notification.meta.message_id ?? ''} as ${uuid}`)
  return true
}

/** A program's message, as a local one. */
function say(from: string, text: string): string | null {
  if (stopping || restarting) return null
  return host.send(channelTag('local', { from }, text), `local ${from}`.trim())
}

// the office's side is in the post office: the session's facts go there, where it reads them
const side: Side = linkedSide(config, store, log, {
  deliver,
  say: (from, text) => say(from, text) !== null,
  permissionAnswer: (requestId, allow) => host.permissionAnswer(requestId, allow),
  startAfresh,
  toolsChanged: () => {
    log('the office has other tools now')
    session?.toolsChanged?.().catch(e => log(`could not tell the session: ${e}`))
  },
  pairDevice: async () => {
    if (!remoteName) return { off: 'Remote Control is off for this agent (remoteControl in the chart)' }
    if (harness !== codex) return { off: `a ${harness.name} session needs no pairing: it shows in the app of the account it is signed in with` }
    if (!session?.pairDevice) throw new Error('the session has not started yet; try again in a minute')
    return session.pairDevice()
  },
})
const host = new SessionHost(side.facts, log)
host.asker = request => side.askPermission(request)
// ask mode wants a person for every step, however simple
if (permissionsOf(process.env.WSTACK_PERMISSIONS) !== 'ask') host.tries = new PermissionTries(retriesOf(process.env.WSTACK_PERMISSION_RETRIES))
host.onRead = messageId => side.markRead(messageId)

// Remote Control, as an interactive session has with --remote-control: the CLI inside the session
// runs its own bridge, under this name (see remote-control.ts)
const remoteName = process.env.WSTACK_REMOTE_CONTROL
async function remoteControl(): Promise<void> {
  if (!remoteName || !session || harness !== claude) return
  const on = await enableRemoteControl(session.raw, store, remoteName, log, config.features.handoff)
  if (on === false) setTimeout(() => void remoteControl(), 60_000)
}

// programs on this machine reach the session here (see say.ts), and `wstack on` the people's computers
const socketPath = join(config.stateDir, 'host.sock')
rmSync(socketPath, { force: true })
Bun.serve({
  unix: socketPath,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === '/say') {
      if (stopping || restarting) return Response.json({ error: stopping ? 'shutting down: the session ends, and starts again in the next pod' : 'restarting after a handoff: try again in a minute' }, { status: 409 })
      const body = (await request.json().catch(() => ({}))) as { text?: string; from?: string }
      if (!body.text?.trim()) return Response.json({ error: 'nothing to say' }, { status: 400 })
      return Response.json({ uuid: say(body.from ?? 'local', body.text) })
    }
    if (request.method === 'POST' && url.pathname === '/computers') {
      try {
        return Response.json(await side.computers((await request.json()) as Parameters<Side['computers']>[0]))
      } catch (e) {
        return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
      }
    }
    if (url.pathname === '/status') return Response.json(host.status())
    return new Response('not found', { status: 404 })
  },
})

// the office's logs, when the chart has them on: the transcripts go to the collector (ship-logs.ts)
const logsTo = logsConfig()
const home = process.env.HOME ?? '/home/claude'
const shipper = logsTo
  ? new LogShipper({
      ...logsTo,
      folders: [
        { harness: 'claude', dir: join(home, '.claude', 'projects') },
        { harness: 'codex', dir: join(process.env.CODEX_HOME ?? join(home, '.codex'), 'sessions') },
        // its blind runs' (blind.ts), which are agents of its own kind. The agent is told where they
        // are, beside their reports, so they stay
        { harness: process.env.WSTACK_HARNESS === 'codex' ? 'codex' : 'claude', dir: join(home, 'blind'), keep: true },
      ],
      stateFile: join(config.stateDir, 'logs-sent.json'),
      log,
    })
  : null
shipper?.start()

/** What runs the session: Claude Code, or Codex with WSTACK_HARNESS=codex. */
const harness: Harness = process.env.WSTACK_HARNESS === 'codex' ? codex : claude
const hasConversation = (cwd: string) => harness.hasConversation(cwd)

// with handoffs, every session starts fresh from the last handoff (but see resume, below)
const handoff = config.features.handoff
  ? new Handoff(
      {
        stateDir: config.stateDir,
        softRatio: config.timing.handoffAt,
        hardRatio: config.timing.handoffNowAt,
        idleMs: config.timing.handoffIdleMs,
        idleTokens: config.timing.handoffIdleTokens,
        // half the grace period each for the turn running and the note, less a minute for the rest
        drainStepMs: Math.max(30_000, (SHUTDOWN_MS - 60_000) / 2),
      },
      {
        send: text => void host.send(channelTag('local', { from: 'wstack' }, text), 'local handoff'),
        interrupt: () => host.interrupt(session),
        restart: reason => {
          log(`restarting: ${reason}`)
          markPlannedExit(config.stateDir)
          restarting = true
          void next()
        },
        stop: written => void end(written ? 'the handoff is written' : 'the handoff was not written in time'),
        log,
      },
    )
  : null

/**
 * SIGTERM: the pod is being stopped. The post office holds what comes from now on, and the agent
 * writes its handoff (handoff.ts drain) once the turn running ends; then end() exits. Without
 * handoffs, or before the session has started, it exits at once: the next start resumes.
 */
async function shutdown(signal: string): Promise<void> {
  // a second signal (someone at a terminal pressing ^C again): stop now
  if (stopping) return end(`${signal} again`)
  stopping = true
  log(`${signal}: the pod is shutting down`)
  // the link may be down: not waiting on it longer than a few seconds
  await Promise.race([side.park().catch(e => log(`shutdown: ${e}`)), Bun.sleep(5000)])
  if (!session || !handoff?.drain()) return end('nothing to hand off')
  // the restart the handoff leads to is expected
  markPlannedExit(config.stateDir)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

/**
 * Ends the session and this process, for the next session to start in this container. The link goes
 * first, so the post office keeps what comes from now on. The container no longer ends what is left
 * of the session, so it is waited for.
 */
async function next(): Promise<void> {
  // whatever hangs, the next session starts
  setTimeout(() => process.exit(RESTART), 20_000)
  const running = childrenOf(process.pid)
  await side.stop().catch(() => {})
  // without a note in time a turn may still be running: stopped first, its command ends with it
  if (session) await Promise.race([host.interrupt(session).catch(e => log(`restart: interrupt failed: ${e}`)), Bun.sleep(3000)])
  session?.close()
  await ended(running, 10_000)
  // after the session, so the last lines of its transcript are sent too
  await shipper?.stop()
  process.exit(RESTART)
}

/** Ends the session and this process, for the shutdown. */
async function end(why: string): Promise<void> {
  log(`stopping: ${why}`)
  if (session) {
    await host.interrupt(session).catch(e => log(`stop: interrupt failed: ${e}`))
    session.close()
  }
  await Promise.all([side.stop().catch(() => {}), shipper?.stop()])
  process.exit(0)
}

const freshMarker = join(config.stateDir, 'fresh-start')
const fresh = existsSync(freshMarker) ? readFileSync(freshMarker, 'utf8') : null
if (fresh !== null) rmSync(freshMarker, { force: true })
// with handoffs, a restart that did not come from one resumes the conversation once, to have its
// handoff written before anything is lost (see handoff.ts)
const resume = handoff?.shouldResume(hasConversation(process.cwd()), fresh !== null) ?? false

// the last session ended by writing its handoff, so nothing goes back to its conversation: the old
// transcripts go, once the office's logs have them (ship-logs.ts). A session the agent started
// itself and left running may still be writing one; they then wait for the next handoff
if (shipper && handoff?.planned()) {
  if (harnessRuns()) log('logs: a session the agent started still runs, so the old transcripts stay for now')
  else await shipper.clear().catch(e => log(`logs: could not delete the old transcripts (${e})`))
}

// not connected within two minutes (the post office not up, or DNS down at start, found when the
// cluster's DNS was restarting): exit, so the container starts again, rather than
// wait forever not listening. Only the connection counts: reading what was missed can take longer
// on a big server.
const deadline = setTimeout(() => {
  if (connected) return
  log('could not connect within two minutes; exiting so the container restarts')
  process.exit(1)
}, 120_000)
// started before the session: the tools and their instructions come from the post office
await side.start().catch(e => {
  log(`could not start: ${e}`)
  process.exit(1)
})
clearTimeout(deadline)

// blind research runs (blind.ts): with WSTACK_BLIND, this agent gets the tools, and the runs' gateway
// is served on this pod's address, the only place in the office the runs can reach
const blind = process.env.WSTACK_BLIND === '1' && process.env.WSTACK_POD_IP ? startBlind(process.env.WSTACK_POD_IP) : null
function startBlind(podIp: string): BlindDesk {
  const port = Number(process.env.WSTACK_BLIND_PORT || 8791)
  const desk = new BlindDesk({
    stateDir: config.stateDir,
    home: process.env.HOME ?? '/home/claude',
    harness: harness === codex ? 'codex' : 'claude',
    defaults:
      harness === codex
        ? { model: process.env.WSTACK_CODEX_MODEL || undefined, effort: process.env.WSTACK_CODEX_EFFORT || undefined, fast: process.env.WSTACK_FAST === '1' }
        : { model: process.env.ANTHROPIC_MODEL || undefined, effort: process.env.CLAUDE_CODE_EFFORT_LEVEL || undefined, fast: process.env.WSTACK_FAST === '1' },
    office: { start: (runs, gateway) => side.blind('start', { runs, gateway }), stop: ids => side.blind('stop', { ids }) },
    gatewayUrl: `http://${podIp.includes(':') ? `[${podIp}]` : podIp}:${port}`,
    tools: { list: () => side.tools(), call: (name, args) => side.callRaw(name, args) },
    usage: () => host.usage?.() ?? null,
    tell: text => void host.send(channelTag('local', { from: 'wstack' }, text), 'local blind'),
    log,
  })
  Bun.serve({ port, hostname: '0.0.0.0', idleTimeout: 255, fetch: desk.fetch })
  log(`blind runs: gateway on port ${port}`)
  return desk
}

session = harness.start({
  cwd: process.cwd(),
  input: host.input(),
  tools: {
    instructions: side.instructions(),
    list: () => (blind ? [...side.tools(), ...BLIND_TOOL_DEFS] : side.tools()),
    call: (name, args) => (blind && BLIND_TOOLS.has(name) ? blind.call(name, args) : side.call(name, args)),
  },
  mcpServers: withSecrets(loadExtras().mcpServers, log),
  // the conversation goes on across restarts, unless the manager asked for a fresh one (or
  // there has never been one: continuing nothing is an error). An agent moving over from an
  // interactive session continues that one
  resume: resume || (!handoff && fresh === null && (store.getFact('hook_seen') !== null || hasConversation(process.cwd()))),
  permissions: permissionsOf(process.env.WSTACK_PERMISSIONS),
  handoffs: handoff !== null,
  canUseTool: (toolName, input, signal, ask) => host.canUseTool(toolName, input, signal, ask),
  onStop: (alreadyBlocked, crons) => {
    host.rememberCrons(crons)
    return side.stopGate(alreadyBlocked).catch(e => {
      log(`stop gate: ${e}`)
      return {}
    })
  },
  onCompacted: () => handoff?.onCompacted(),
  log,
})

// how full the disk under the home is, on every message (disk.ts)
host.disk = diskReader(process.env.HOME ?? '/home/claude', log)

// how much of the plan is used, on every message (usage.ts): asked of the session every few minutes
const askUsage = session.usage
if (askUsage) {
  // a window the agent had used up resets: it is told, as a local message from wstack
  const usage = new UsageWatch(askUsage, log, notice => void host.send(channelTag('local', { from: 'wstack' }, notice), 'local usage'), storedUsage(store))
  usage.start()
  host.usage = () => usage.text()
} else log(`usage: the ${harness.name} session can't say how much of the plan is used; messages go without it`)

if (fresh !== null) void side.announceFreshStart(`${Date.now()}:${fresh}`).catch(e => log(`fresh start notice: ${e}`))
if (handoff) setInterval(() => handoff.checkIdle(host.probe().status === 'busy'), 60_000)
log('ready')
// a resumed session writes its handoff first; a fresh one reads the latest
if (resume) handoff!.askAfterResume()
else {
  const handed = handoff?.startNotice()
  const kept = process.env.WSTACK_KEPT_RUNNING ? `\n\n${KEPT_RUNNING}` : ''
  if (handed) host.send(channelTag('local', { from: 'wstack' }, handed + kept), 'local handoff')
}
// the timers the agent had before this restart, which do not survive one headless. after any
// restart, a requested fresh start too: its first Stop hook would otherwise overwrite the list
const crons = host.cronNotice()
if (crons) host.send(channelTag('local', { from: 'wstack' }, crons), 'local wstack')
// what changed since the last start: the office updated, the machine restarted, or a restart the
// desk didn't choose (notices.ts)
let notices: string[] = []
try {
  notices = startNotices({ stateDir: config.stateDir, version: process.env.WSTACK_OFFICE_VERSION, changelog: process.env.WSTACK_CHANGELOG })
} catch (e) {
  log(`notices: ${e}`)
}
if (notices.length) host.send(channelTag('local', { from: 'wstack' }, notices.join('\n\n')), 'local notice')
void remoteControl()

let checkingUsage = false
try {
  for await (const event of session.events) {
    if (event.type === 'log') {
      log(event.line)
      continue
    }
    if (event.type !== 'step') host.event(event)
    if (!handoff) continue
    if (event.type === 'turn-end') handoff.onTurnEnd(event)
    // after each step, how full the context is against the compaction threshold
    if (event.type === 'step' && !checkingUsage) {
      checkingUsage = true
      void session
        .contextUsage()
        // the model's own window, so the marks follow whatever model the agent runs
        .then(u => handoff.onUsage(u.totalTokens, u.maxTokens, host.probe().status === 'busy'))
        .catch(e => log(`handoff: could not read the context usage (${e})`))
        .finally(() => (checkingUsage = false))
    }
  }
} catch (e) {
  // closing the session for a shutdown, or for the next one, ends it this way too
  if (!stopping && !restarting) throw e
}

// a shutdown's end() exits, and so does next(); otherwise the session ended by itself
if (!stopping && !restarting) {
  log('the session ended')
  await Promise.all([side.stop(), shipper?.stop()])
  process.exit(0)
}
