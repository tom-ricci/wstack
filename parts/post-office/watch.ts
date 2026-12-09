/**
 * What the agent's session is doing, as far as the harness can tell: working, idle or stopped on a
 * failure, from what the hook last reported or else from recent activity, and whether it is away
 * so that nothing is handed to it. The rest of the harness (core.ts) asks this before it hands
 * something over, reminds the agent, or reports it stuck. It keeps when the agent was last given
 * something or last did something, and the session as last known is kept in the record.
 */

import type { Config } from '@wstack/common/config.ts'
import type { Store } from '@wstack/common/store.ts'

/** A session reported as working for longer than this without any sign of life is taken to have ended without saying so. */
const STALE_WORK_MS = 2 * 60 * 60_000
/** With no hook reporting, how long after a delivery or tool call the agent is taken to be working. */
const ASSUMED_WORK_MS = 90_000

/**
 * `failed`: the last turn ended in an error, so the agent stopped without finishing what it was doing.
 */
export type Session = { state: 'working' | 'idle' | 'failed'; at: number; hook: boolean; error?: string }

export class SessionWatch {
  private lastActivity = 0
  /** When the agent last called one of this harness's tools: a sign of life, unlike being handed something. */
  private toolAt = 0

  constructor(
    private config: Config,
    private store: Store,
    private now: () => number,
    /** Why the session is away just now, or null (CoreOptions.hold). */
    private hold: (() => string | null) | null,
  ) {}

  /** When the agent last called one of this harness's tools. */
  get lastToolAt(): number {
    return this.toolAt
  }

  /** Notes that the session was just given something to do, or did something. */
  active(byAgent = false): void {
    this.lastActivity = this.now()
    if (byAgent) this.toolAt = this.lastActivity
    const known = this.readSession()
    if (!known || known.state !== 'working') this.store.setFact('session', JSON.stringify({ state: 'working', at: this.lastActivity, hook: false }))
  }

  /** The session as last recorded, by the hook or by `active`. */
  readSession(): Session | null {
    const raw = this.store.getFact('session')
    if (!raw) return null
    try {
      return JSON.parse(raw) as Session
    } catch {
      return null
    }
  }

  /** Whether the agent is working, from what the hook last reported, else from recent activity. */
  session(now: number): Session {
    const hookSeen = this.store.getFact('hook_seen') !== null
    const known = this.readSession()
    if (known && hookSeen) {
      const stale = known.state === 'working' && now - Math.max(known.at, this.lastActivity) > STALE_WORK_MS
      return stale ? { state: 'idle', at: known.at, hook: true } : known
    }
    const at = Math.max(known?.at ?? 0, this.lastActivity)
    return { state: now - at < ASSUMED_WORK_MS ? 'working' : 'idle', at, hook: false } as Session
  }

  /** The last sign that the session is doing anything: a hook, a tool call, or something handed to it. */
  lastSign(): number {
    const known = this.readSession()
    return Math.max(known?.at ?? 0, this.toolAt, Number(this.store.getFact('alive') ?? 0))
  }

  /** How long a session that should be working has shown no activity, or 0 when that is not the case. */
  quietFor(now: number): number {
    const wait = this.config.timing.quietMs
    if (wait <= 0 || this.store.getFact('hook_seen') === null) return 0
    const known = this.readSession()
    if (known?.state !== 'working') return 0
    const quiet = now - this.lastSign()
    return quiet >= wait ? quiet : 0
  }

  /** When the turn the session is in began, if a hook is reporting turns; otherwise unknown. */
  turnStart(): number | null {
    if (this.store.getFact('hook_seen') === null) return null
    const known = this.readSession()
    return known?.state === 'working' ? known.at : null
  }

  /**
   * Why nothing is handed to the session just now, or null. While this says anything, messages
   * wait in the record, marked with the parked reaction, and the presence says why; those that
   * waited go at the first tick after. It is worked out afresh each time and never set: the
   * session is away (whoever runs the harness says so: parked while its pod stops, a link that is down),
   * or it is out of usage (the session host recorded until when).
   */
  holding(now = this.now()): string | null {
    const away = this.hold?.() ?? null
    if (away) return away
    // out of usage: messages wait as for a deploy, with no reminders or reports of a stuck session
    const limitedUntil = Number(this.store.getFact('limited_until') ?? 0)
    return limitedUntil > now ? `Out of usage: back at ${new Date(limitedUntil).toISOString().slice(11, 16)} UTC` : null
  }
}
