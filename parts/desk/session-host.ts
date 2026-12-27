/**
 * The part of the headless host (host.ts) that deals with the session: what goes in, what the CLI
 * says happened to it, whether a turn is running, and the questions the session asks the host.
 * The session is passed in, so tests drive it with a fake (session-host.test.ts).
 */

import { randomUUID } from 'crypto'
import { stopGate } from '@wstack/common/stopgate.ts'
import type { Store } from '@wstack/common/store.ts'
import { claudeEvents } from './claude-events.ts'
import type { SessionEvent } from './harness.ts'
import { PermissionTries, tryAgain } from './permission-tries.ts'

/** The facts the session host keeps: the record, or behind a post office, a copy that also tells it. */
export type Facts = Pick<Store, 'getFact' | 'setFact'>
import type { Notification, PermissionRequest } from '@wstack/common/types.ts'

/** A user message as the Agent SDK takes it (SDKUserMessage), kept to the fields used here. */
export type UserMessage = {
  type: 'user'
  uuid: string
  message: { role: 'user'; content: string | unknown[] }
  parent_tool_use_id: null
  priority: 'now' | 'next' | 'later'
}

/** What the host needs of a running session to stop its turn. */
export type Session = { interrupt(): Promise<unknown> }

/** retry: nobody denied it; the agent is to try again in a simpler form (permission-tries.ts). */
export type PermissionResult = { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string; retry?: true }

/** What a harness knows about a question it asks (canUseTool). */
export type AskContext = {
  /** Why it asks (auto mode couldn't decide, say). */
  why?: string
  /** The model's message the call is in: calls made together share it. */
  step?: string
  /** The subagent that made the call, if one did. */
  agent?: string
  /** Only a person can answer this (a plan to approve): saying it more simply changes nothing. */
  person?: boolean
}

/** What a person in Discord is asked, and how their answer comes back (core.askPermission and permissionAnswer). */
export type Asker = (request: PermissionRequest) => Promise<void>

type Cron = { schedule: string; recurring?: boolean; prompt?: string }

/** A turn's error that means the plan ran out, when no rate_limit_event said so first. */
const LIMIT_ERROR = /usage limit|rate[ _]limit|limit reached/i
/** Out of usage with no reset time given: try again after this. */
const RETRY_WITHOUT_RESET_MS = 30 * 60_000
type Lifecycle = { uuid: string; state: string; at: number; what: string }

export class SessionHost {
  private queue: UserMessage[] = []
  private wake: (() => void) | null = null
  private busy = false
  /**
   * Out of usage until then (ms): the plan's limit was reached. Nothing goes into the session before
   * it, and the turn the limit stopped is handed over again after it. 0: not limited.
   */
  limitedUntil = 0
  /** What went into the session, by uuid, so a turn the limit stopped can be handed over again. */
  private readonly sent = new Map<string, UserMessage>()
  /** The messages the running turn took in. */
  private turn: string[] = []
  private interrupting = false
  private readonly recent: Lifecycle[] = []
  private readonly what = new Map<string, string>()
  private readonly answers = new Map<string, (allow: boolean) => void>()
  /** The Discord message each delivery carried, by uuid, so the harness can be told when it is read. */
  private readonly carried = new Map<string, string>()
  asker: Asker | null = null
  /** How often what the harness's check flags goes back to the agent before the admins are asked. */
  tries = new PermissionTries(0)
  /** Told when the session starts on a delivery: the agent has now read that message. */
  onRead: ((messageId: string) => void) | null = null

  constructor(
    private readonly store: Facts,
    private readonly log: (line: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** The session's input: what send() queues, in order, for as long as the session runs. */
  async *input(): AsyncGenerator<UserMessage> {
    while (true) {
      // out of usage: everything waits for the reset, rather than failing one turn after another
      // (a new message, or word that usage is back, wakes it to look again)
      while (this.limitedUntil > this.now()) {
        await new Promise<void>(resolve => {
          this.wake = resolve
          setTimeout(resolve, Math.min(this.limitedUntil - this.now(), 60_000))
        })
        this.wake = null
      }
      while (this.queue.length > 0 && !(this.limitedUntil > this.now())) yield this.queue.shift()!
      if (this.limitedUntil > this.now()) continue
      await new Promise<void>(resolve => (this.wake = resolve))
      this.wake = null
    }
  }

  /** Hands text to the session; it is read at the next step, or starts a turn if none is running. */
  send(text: string | unknown[], what = 'message'): string {
    const uuid = randomUUID()
    this.what.set(uuid, what)
    if (this.what.size > 500) this.what.delete(this.what.keys().next().value!)
    const message: UserMessage = { type: 'user', uuid, message: { role: 'user', content: text }, parent_tool_use_id: null, priority: 'next' }
    this.queue.push(message)
    this.sent.set(uuid, message)
    if (this.sent.size > 200) this.sent.delete(this.sent.keys().next().value!)
    this.wake?.()
    return uuid
  }

  /** How much of the plan is used, for every delivery's usage attribute (see usage.ts). */
  usage: (() => string | null) | null = null

  /** How full the disk under the agent's home is, for every delivery's disk attribute (see disk.ts). */
  disk: (() => string | null) | null = null

  /** A delivery from the harness, as the same <channel> tag Claude Code makes of a channel notification. */
  deliver(n: Notification): string {
    const usage = this.usage?.()
    const disk = this.disk?.()
    const meta = { ...n.meta, ...(usage ? { usage } : {}), ...(disk ? { disk } : {}) }
    const uuid = this.send(channelTag('discord', meta, n.content), `${n.meta.kind ?? 'message'} ${n.meta.message_id ?? ''}`.trim())
    if (n.meta.message_id && !n.meta.kind) {
      this.carried.set(uuid, n.meta.message_id)
      if (this.carried.size > 500) this.carried.delete(this.carried.keys().next().value!)
    }
    return uuid
  }

  /** The session's state, for the harness (what probing Claude Code gives an interactive session). */
  probe(): { status: 'busy' | 'idle' } {
    return { status: this.busy ? 'busy' : 'idle' }
  }

  /** Stops what the session is running now. A message sent after this returns is never stopped by it. */
  async interrupt(session: Session | null): Promise<void> {
    if (!session) return
    this.interrupting = true
    const receipt = (await session.interrupt()) as { still_queued?: string[] } | undefined
    this.log(`interrupted; still queued: ${JSON.stringify(receipt?.still_queued ?? [])}`)
  }

  /**
   * The session asks before using a tool. A question for the person (AskUserQuestion) is turned
   * back to the agent to ask on Discord, where the conversation is. Anything else goes back to the
   * agent a few times, to be done more simply (permission-tries.ts), and then to the admins as a
   * permission card, which waits for their answer.
   */
  async canUseTool(toolName: string, input: Record<string, unknown>, signal?: AbortSignal, ask: AskContext = {}): Promise<PermissionResult> {
    const { why, agent } = ask
    if (toolName === 'AskUserQuestion') {
      return {
        behavior: 'deny',
        message:
          'Nobody answers dialogs in this session. Ask your question on Discord with the reply tool, in the chat it concerns, and continue when the answer arrives as a message.',
      }
    }
    if (!this.asker) return { behavior: 'deny', message: 'No one can approve this here.' }
    const tries = this.tries
    if (!ask.person) {
      const count = tries.next(agent, ask.step)
      if (count !== null) {
        this.log(`permission: ${toolName} went back to the agent, try ${count} of ${tries.max}${why ? ` (${why.slice(0, 200)})` : ''}`)
        return { behavior: 'deny', message: tryAgain(count, tries.max, why), retry: true }
      }
    }
    const requestId = permissionId()
    const answer = new Promise<boolean>(resolve => {
      this.answers.set(requestId, resolve)
      signal?.addEventListener('abort', () => resolve(false))
    })
    const description = why ? `${describe(toolName, input)} (${why.slice(0, 300)})` : describe(toolName, input)
    await this.asker({ requestId, toolName, description, inputPreview: JSON.stringify(input).slice(0, 400), ...(!ask.person && tries.max ? { retries: tries.max } : {}) })
    const allow = await answer
    this.answers.delete(requestId)
    if (!ask.person) tries.answered(agent)
    return allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The admin denied this.' }
  }

  /** An admin's answer to a permission card (core calls this). */
  permissionAnswer(requestId: string, allow: boolean): void {
    this.answers.get(requestId.toLowerCase())?.(allow)
  }

  /**
   * The session's own timers (CronCreate, ScheduleWakeup), as the Stop hook reports them each turn.
   * They live in the session's process and do not come back when it restarts headless, so the
   * host keeps the last list and, after a restart, tells the agent what it had.
   */
  rememberCrons(crons: unknown): void {
    if (!Array.isArray(crons)) return
    const list = crons
      .filter((c): c is Cron => typeof c === 'object' && c !== null && typeof (c as Cron).schedule === 'string')
      .map(c => ({ schedule: c.schedule, recurring: c.recurring === true, prompt: cut(String(c.prompt ?? ''), 500) }))
    this.store.setFact('crons', JSON.stringify(list))
  }

  /** What to tell the agent about the timers it had before a restart, or null if it had none. */
  cronNotice(): string | null {
    let list: Cron[] = []
    try {
      list = JSON.parse(this.store.getFact('crons') ?? '[]') as Cron[]
    } catch {}
    this.store.setFact('crons', '[]')
    if (list.length === 0) return null
    const lines = list.map(c => `- ${c.recurring ? 'every' : 'once'} \`${c.schedule}\`: ${c.prompt}`)
    return [
      'Your session restarted, and its scheduled tasks (CronCreate, ScheduleWakeup) did not survive it. Before the restart you had:',
      ...lines,
      'Create again the ones you still need; a one-shot whose time has passed can be dropped.',
    ].join('\n')
  }

  /** The Stop hook, as a callback: the same gate as the interactive hook script. */
  stop(alreadyBlocked: boolean): { decision: 'block'; reason: string } | Record<string, never> {
    return stopGate(this.store as Store, this.now(), alreadyBlocked) ?? {}
  }

  /** Reads one message from a Claude Code session's output (see claude-events.ts). */
  observe(m: unknown): void {
    for (const e of claudeEvents(m)) this.event(e)
  }

  /** What the session reports, whatever runs it, and keeps the state up to date. */
  event(e: SessionEvent): void {
    if (e.type === 'lifecycle') {
      this.recent.push({ uuid: e.uuid, state: e.state, at: this.now(), what: this.what.get(e.uuid) ?? 'unknown' })
      if (this.recent.length > 50) this.recent.shift()
      if (e.state === 'started') {
        const read = this.carried.get(e.uuid)
        if (read) this.onRead?.(read)
      }
      if (e.state === 'started' && !this.busy) {
        this.busy = true
        this.turn = []
        this.setSession('working')
      }
      if (e.state === 'started') this.turn.push(e.uuid)
    } else if (e.type === 'rate-limit') {
      this.onRateLimit(e)
    } else if (e.type === 'turn-end') {
      this.busy = false
      this.tries.clear()
      // a turn stopped on purpose is not a failure
      const failed = !e.ok && !this.interrupting
      this.interrupting = false
      const error = e.error ?? 'failed'
      if (failed && (e.limit || this.limitedUntil > this.now() || LIMIT_ERROR.test(error))) this.limited(error)
      else if (failed) this.setSession('failed', error)
      else this.setSession('idle')
    } else if (e.type === 'activity') {
      if (e.rateLimited && !(this.limitedUntil > this.now())) this.setLimit(this.now() + RETRY_WITHOUT_RESET_MS)
      this.store.setFact('alive', String(this.now()))
    }
  }

  /** What the session says about the plan's limits: rejected means out of usage until it resets. */
  private onRateLimit(info: Extract<SessionEvent, { type: 'rate-limit' }>): void {
    if (info.status === 'rejected' && !info.overage) {
      this.setLimit(info.resetsAt ?? this.now() + RETRY_WITHOUT_RESET_MS)
    } else if (this.limitedUntil && info.status !== 'rejected') {
      this.setLimit(0)
    }
  }

  private setLimit(until: number): void {
    if (until === this.limitedUntil) return
    this.limitedUntil = until
    // the harness reads it to hold messages and reminders until then (core.ts)
    this.store.setFact('limited_until', String(until))
    this.log(until ? `out of usage until ${new Date(until).toISOString()}` : 'usage available again')
    this.wake?.()
  }

  /**
   * A turn the plan's limit stopped: not a failure of the agent's. What it was handling goes in
   * again once the limit resets, with a word on why, so nothing is dropped and nobody has to ask.
   */
  private limited(error: string): void {
    if (!(this.limitedUntil > this.now())) this.setLimit(this.now() + RETRY_WITHOUT_RESET_MS)
    const again = this.turn.map(uuid => this.sent.get(uuid)).filter((m): m is UserMessage => !!m)
    this.turn = []
    const at = new Date(this.limitedUntil).toISOString().slice(11, 16)
    const note = channelTag(
      'local',
      { from: 'wstack' },
      `Your last turn stopped because the team's Claude plan ran out of usage (${error.slice(0, 200)}). It reset at ${at} UTC. ` +
        (again.length ? 'Here again is what you were handling when it stopped; carry on with it.' : 'Carry on with what you were doing.'),
    )
    this.queue.unshift(...again.map(m => ({ ...m, uuid: randomUUID() })))
    this.queue.unshift({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: note }, parent_tool_use_id: null, priority: 'next' })
    this.log(`limited: ${again.length} message(s) go in again after ${at} UTC`)
    this.setSession('idle')
  }

  /** What the session is doing and what happened to the last messages, for a person looking in. */
  status(): { busy: boolean; queued: number; recent: Lifecycle[]; limitedUntil?: number } {
    return { busy: this.busy, queued: this.queue.length, recent: [...this.recent].slice(-20), ...(this.limitedUntil > this.now() ? { limitedUntil: this.limitedUntil } : {}) }
  }

  // the record keeps the session's state the way the hook script writes it for an interactive
  // session, so the rest of the harness reads it unchanged
  private setSession(state: 'working' | 'idle' | 'failed', error?: string): void {
    const now = this.now()
    this.store.setFact('hook_seen', String(now))
    if (state === 'failed') {
      try {
        const before = JSON.parse(this.store.getFact('session') ?? '{}') as { state?: string; at?: number }
        if (before.state === 'working' && before.at) this.store.setFact('failed_turn_start', String(before.at))
      } catch {}
    }
    this.store.setFact('session', JSON.stringify({ state, at: now, hook: true, ...(error ? { error } : {}) }))
  }
}

/** A prompt kept for the restart notice: a long one is cut, and says so. */
function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… (cut: the prompt was ${text.length} characters)`
}

/** The tag Claude Code wraps a channel message in: <channel source="…" key="value">content</channel>. */
export function channelTag(source: string, meta: Record<string, string | undefined>, content: string): string {
  const attrs = Object.entries(meta)
    .filter(([key, value]) => /^[a-z_]+$/.test(key) && value !== undefined)
    .map(([key, value]) => ` ${key}="${String(value).replace(/["<>\n]/g, ' ')}"`)
    .join('')
  return `<channel source="${source}"${attrs}>\n${content}\n</channel>`
}

/** Five letters, as Claude Code's own permission ids, so the "yes <id>" answer works the same. */
function permissionId(): string {
  const letters = 'abcdefghijkmnopqrstuvwxyz'
  return Array.from({ length: 5 }, () => letters[Math.floor(Math.random() * letters.length)]).join('')
}

function describe(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'Bash' && typeof input.command === 'string') return `Run: ${input.command.slice(0, 200)}`
  if (typeof input.file_path === 'string') return `${toolName} ${input.file_path}`
  return toolName
}
