/**
 * What the office itself does, sent to its logs (parts/logs) when the chart has them on: each
 * message and what became of it, the router's decisions and what they cost, when each agent took
 * what it was handed, tool calls, permission prompts, sessions, links and every line the post
 * office writes. The agents' transcripts say what each agent saw; this says what it was never
 * shown, what it waited for, and why.
 *
 * Messages come from each mailbox's record, which keeps the ids of those that changed until they
 * are sent (store.ts), so none is lost and the first start sends the whole record. Events are kept
 * in memory and sent every couple of seconds: a manager that is killed loses the last few, and one
 * that can't reach the logs for long keeps the newest. Nothing here ever holds up the office.
 */

import type { Store } from '@wstack/common/store.ts'
import type { LoopEvent } from '@wstack/router/loops.ts'
import type { RouterEvent, Used } from '@wstack/router/router.ts'

/** What an event says, by name. Undefined ones are left out. */
export type Attrs = Record<string, string | number | boolean | null | undefined | string[]>

/** Notes that something happened. agent: whose it is, by its id in the office, or '' for the office's own. */
export interface OfficeLog {
  /** id: what makes it one event; noted again with the same id, it replaces the first. at: when it began. */
  note(name: string, agent: string, attrs: Attrs, more?: { id?: string; at?: number }): void
}

/** For an office without logs. */
export const noLog: OfficeLog = { note() {} }

/** An event as it is sent. */
export type OfficeEvent = { name: string; agent: string; id: string; at: number; attrs: Record<string, string> }
/** A message as it is sent: how one mailbox has it. */
export type OfficeMessage = { agent: string } & ReturnType<Store['unsent']>[number]['message']

/** Where the logs go, if the chart says so (as the desks are told: desk/ship-logs.ts). */
export function officeLogConfig(env: Record<string, string | undefined> = process.env): { url: string; token: string } | null {
  return env.WSTACK_LOGS_URL && env.WSTACK_LOGS_TOKEN ? { url: env.WSTACK_LOGS_URL.replace(/\/+$/, ''), token: env.WSTACK_LOGS_TOKEN } : null
}

const spent = (u: Used | undefined): Attrs =>
  u ? { model: u.model, input_tokens: u.input, output_tokens: u.output, cache_read_tokens: u.cacheRead, cache_write_tokens: u.cacheWrite, cost_usd: u.costUsd, api_ms: u.apiMs } : {}

/** Notes each look at whether agents talk in circles. */
export function noteLoops(logs: OfficeLog): (event: LoopEvent) => void {
  return ({ request: r, verdict, why, ms, used, warning }) =>
    logs.note('loop_check', '', { chat_id: r.chat, message_id: r.message, run: r.run, verdict, warning, why, ms, ...spent(used) }, { at: Date.now() - ms })
}

/** Notes what the router decided. mailbox: an agent's id in the office, from its bot's. */
export function noteRouter(logs: OfficeLog, mailbox: (bot: string) => string): (event: RouterEvent) => void {
  return event => {
    if ('decision' in event) {
      const { decision: d, request: { message: m }, used } = event
      logs.note(
        'decision', '',
        {
          message_id: m.id, by: d.by, woke: d.wake.map(mailbox), named: (m.holders ?? []).map(mailbox), reason: d.reason, reading: d.reading, loop: d.loop,
          files: m.attachments?.length ?? 0, ms: d.ms, ...spent(used),
        },
        { id: m.id, at: Date.now() - d.ms },
      )
    } else {
      const { pass: p, next, ms, used } = event
      logs.note('pass', mailbox(p.agent), { message_id: p.message, reason: p.reason, suggest: p.suggest, next: next === null ? '' : mailbox(next), ms, ...spent(used) }, { at: Date.now() - ms })
    }
  }
}

const MOST_EVENTS = 20_000
const EVENTS_AT_ONCE = 1000
const MESSAGES_AT_ONCE = 300

const text = (v: NonNullable<Attrs[string]>) => (Array.isArray(v) ? v.join(' ') : String(v))

export class OfficeLogSender implements OfficeLog {
  private events = new Map<string, OfficeEvent>()
  private dropped = 0
  private readonly mailboxes = new Map<string, Store>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private failing = false
  private wait = 0

  constructor(
    private readonly o: { url: string; token: string; log: (line: string) => void; everyMs?: number; mostEvents?: number; fetch?: typeof fetch },
  ) {}

  note(name: string, agent: string, attrs: Attrs, more: { id?: string; at?: number } = {}): void {
    const id = more.id ?? crypto.randomUUID()
    const said = Object.entries(attrs).filter((e): e is [string, NonNullable<Attrs[string]>] => e[1] !== undefined && e[1] !== null)
    const key = JSON.stringify([agent, name, id])
    // last again, so that the oldest go first when there are too many
    this.events.delete(key)
    this.events.set(key, { name, agent, id, at: more.at ?? Date.now(), attrs: Object.fromEntries(said.map(([k, v]) => [k, text(v)])) })
    while (this.events.size > (this.o.mostEvents ?? MOST_EVENTS)) {
      this.events.delete(this.events.keys().next().value!)
      this.dropped++
    }
  }

  /** Sends this mailbox's messages as they change, and those already in its record. */
  follow(agent: string, store: Store): void {
    store.keepUnsent(true)
    this.mailboxes.set(agent, store)
  }

  start(): void {
    const again = async () => {
      await this.once()
      if (!this.stopped) this.timer = setTimeout(() => void again(), Math.max(this.wait, this.o.everyMs ?? 2000))
    }
    this.timer = setTimeout(() => void again(), this.o.everyMs ?? 2000)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
  }

  /** Sends everything there is. */
  async once(): Promise<void> {
    try {
      while (this.events.size) {
        const batch = [...this.events].slice(0, EVENTS_AT_ONCE)
        const lost = this.dropped
        const said: OfficeEvent[] = lost ? [{ name: 'events_lost', agent: '', id: crypto.randomUUID(), at: Date.now(), attrs: { count: `${lost}`, why: 'the logs could not be reached for too long' } }] : []
        await this.send({ events: [...batch.map(([, e]) => e), ...said] })
        this.dropped -= lost
        // one noted again meanwhile stays, to be sent as it is now
        for (const [key, e] of batch) if (this.events.get(key) === e) this.events.delete(key)
      }
      for (const [agent, store] of this.mailboxes) {
        for (;;) {
          const changed = store.unsent(MESSAGES_AT_ONCE)
          if (!changed.length) break
          await this.send({ messages: changed.map(c => ({ agent, ...c.message })) })
          store.sent(changed.map(c => c.seq))
        }
      }
      if (this.failing) this.o.log('logs: the collector takes them again')
      this.failing = false
      this.wait = 0
    } catch (e) {
      if (!this.failing) this.o.log(`logs: not sent (${e}); trying again until they are`)
      this.failing = true
      this.wait = Math.min(60_000, Math.max(this.o.everyMs ?? 2000, this.wait * 2))
    }
  }

  private async send(body: { events?: OfficeEvent[]; messages?: OfficeMessage[] }): Promise<void> {
    const response = await (this.o.fetch ?? fetch)(`${this.o.url}/office`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`the collector answered ${response.status}`)
    await response.arrayBuffer()
  }
}
