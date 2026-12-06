/**
 * The part of the headless host (host.ts) that deals with the session: what goes in, what the CLI
 * says happened to it, whether a turn is running, and the questions the session asks the host.
 * The session is passed in, so tests drive it with a fake (session-host.test.ts).
 */

import { randomUUID } from 'crypto'
import { stopGate } from '@wstack/common/stopgate.ts'
import type { Store } from '@wstack/common/store.ts'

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

/** What the host needs of a running session: its output, and a way to stop the turn. */
export type Session = AsyncIterable<unknown> & { interrupt(): Promise<unknown> }

export type PermissionResult = { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }

/** What a person in Discord is asked, and how their answer comes back (core.askPermission and permissionAnswer). */
export type Asker = (request: PermissionRequest) => Promise<void>

type Cron = { schedule: string; recurring?: boolean; prompt?: string }
type RateLimitInfo = { status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number; overageStatus?: string }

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

  /** A delivery from the harness, as the same <channel> tag Claude Code makes of a channel notification. */
  deliver(n: Notification): string {
    const usage = this.usage?.()
    const meta = usage ? { ...n.meta, usage } : n.meta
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
   * back to the agent to ask on Discord, where the conversation is; anything else goes to the
   * admins as a permission card, and waits for their answer.
   */
  async canUseTool(toolName: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<PermissionResult> {
    if (toolName === 'AskUserQuestion') {
      return {
        behavior: 'deny',
        message:
          'Nobody answers dialogs in this session. Ask your question on Discord with the reply tool, in the chat it concerns, and continue when the answer arrives as a message.',
      }
    }
    if (!this.asker) return { behavior: 'deny', message: 'No one can approve this here.' }
    const requestId = permissionId()
    const answer = new Promise<boolean>(resolve => {
      this.answers.set(requestId, resolve)
      signal?.addEventListener('abort', () => resolve(false))
    })
    await this.asker({ requestId, toolName, description: describe(toolName, input), inputPreview: JSON.stringify(input).slice(0, 400) })
    const allow = await answer
    this.answers.delete(requestId)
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

  /** Reads one message from the session's output and keeps the state up to date. */
  observe(m: unknown): void {
    const message = m as { type?: string; subtype?: string; command_uuid?: string; state?: string; errors?: string[] }
    if (message.type === 'command_lifecycle' && message.command_uuid && message.state) {
      this.recent.push({ uuid: message.command_uuid, state: message.state, at: this.now(), what: this.what.get(message.command_uuid) ?? 'unknown' })
      if (this.recent.length > 50) this.recent.shift()
      if (message.state === 'started') {
        const read = this.carried.get(message.command_uuid)
        if (read) this.onRead?.(read)
      }
      if (message.state === 'started' && !this.busy) {
        this.busy = true
        this.turn = []
        this.setSession('working')
      }
      if (message.state === 'started') this.turn.push(message.command_uuid)
    } else if (message.type === 'rate_limit_event') {
      this.onRateLimit((m as { rate_limit_info?: RateLimitInfo }).rate_limit_info)
    } else if (message.type === 'result') {
      this.busy = false
      // a turn stopped on purpose is not a failure
      const failed = message.subtype !== 'success' && !this.interrupting
      this.interrupting = false
      const error = `${message.subtype}${message.errors?.length ? `: ${message.errors.join('; ')}` : ''}`
      if (failed && (this.limitedUntil > this.now() || LIMIT_ERROR.test(error))) this.limited(error)
      else if (failed) this.setSession('failed', error)
      else this.setSession('idle')
    } else if (message.type === 'assistant' || message.type === 'user') {
      if ((m as { error?: string }).error === 'rate_limit' && !(this.limitedUntil > this.now())) this.setLimit(this.now() + RETRY_WITHOUT_RESET_MS)
      this.store.setFact('alive', String(this.now()))
    }
  }

  /** What the CLI says about the plan's limits: rejected means out of usage until it resets. */
  private onRateLimit(info: RateLimitInfo | undefined): void {
    if (!info) return
    const overage = info.overageStatus === 'allowed' || info.overageStatus === 'allowed_warning'
    if (info.status === 'rejected' && !overage) {
      this.setLimit(info.resetsAt ? info.resetsAt * 1000 : this.now() + RETRY_WITHOUT_RESET_MS)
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
      { from: 'switchboard' },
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
