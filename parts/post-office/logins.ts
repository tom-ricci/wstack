/**
 * When the agents' logins run out. A Claude login runs out on a fixed date, however much it
 * is used, and only a person can make another. The agent may work on for some hours after it, on the
 * access token it still holds; from then on every turn fails. The date
 * is known from the day it signs in, so each desk is asked for it every hour (login-expires,
 * parts/desk/admin.ts), and the office bot DMs the admins ahead of it: some days before, the day
 * before, and once it has passed. What was told is kept in a file, so a restart doesn't repeat it.
 *
 * A login without a date (the office's token, an API key, Codex's, which renews itself) is left alone.
 */

import { readFileSync, writeFileSync } from 'fs'

const HOUR_MS = 3600_000
const DAY_MS = 24 * HOUR_MS
/** How often the desks are asked. */
export const LOGINS_EVERY_MS = HOUR_MS
/** The admins are told when a login has this long left, or less; 0 is once it has run out. */
export const WARN_AT_MS = [5 * DAY_MS, DAY_MS, 0]
/** A date this much later than the one told about is another login's. */
const NEW_LOGIN_MS = HOUR_MS

type Told = Record<string, { expiresAt: number; at: number }>
/** An agent whose login is running out. */
export type Expiring = { id: string; name: string; expiresAt: number }

export type LoginsOptions = {
  agents: { id: string; name: string }[]
  /** Asks an agent's desk when its login runs out: null, no date. Throws when the desk can't be asked. */
  ask(id: string): Promise<number | null>
  /** Tells the admins. False: nobody could be told, so it is tried again. */
  tell(text: string, logins: Expiring[]): Promise<boolean>
  /** Where what was told is kept. */
  file: string
  now?: () => number
  log?: (line: string) => void
}

/** The point of WARN_AT_MS a login has come to, or null when it has longer than all of them. */
export function warnAt(expiresAt: number, now: number): number | null {
  const reached = WARN_AT_MS.filter(ms => expiresAt - now <= ms)
  return reached.length ? Math.min(...reached) : null
}

/** What the admins are told, for one agent or several. */
export function expiryText(logins: Expiring[], now: number): string {
  const lines = [...logins]
    .sort((a, b) => a.expiresAt - b.expiresAt)
    .map(l => {
      const at = Math.floor(l.expiresAt / 1000)
      return l.expiresAt <= now
        ? `- **${l.name}**: ran out <t:${at}:R>. It may work for a few more hours, then every turn fails until it's signed in again (\`/wstack login agent:${l.id}\`).`
        : `- **${l.name}**: runs out <t:${at}:R>, on <t:${at}:f> (\`/wstack login agent:${l.id}\`).`
    })
  return `**${logins.length === 1 ? "An agent's login needs" : `${logins.length} agents' logins need`} renewing**\n${lines.join('\n')}\nSign in, then restart the agent: its session uses the new login once it starts again.`
}

export class Logins {
  private readonly dates = new Map<string, number>()
  private readonly now: () => number
  private readonly log: (line: string) => void
  /** One round at a time: a second would tell the admins the same thing. */
  private running: Promise<void> | null = null

  constructor(private readonly options: LoginsOptions) {
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
  }

  /** When the agent's login runs out, as its desk last said. */
  expiresAt(id: string): number | undefined {
    return this.dates.get(id)
  }

  /** Asks an agent's desk again: it has just been signed in, say. */
  async refresh(id: string): Promise<void> {
    try {
      const at = await this.options.ask(id)
      if (at === null) this.dates.delete(id)
      else this.dates.set(id, at)
    } catch (e) {
      // away, or a desk of a version that can't say: the last date it gave still holds
      this.log(`${id}: could not ask when its login runs out: ${e instanceof Error ? e.message : e}`)
    }
  }

  /** Asks every desk, and tells the admins what they have not been told. */
  check(): Promise<void> {
    this.running ??= this.round().finally(() => (this.running = null))
    return this.running
  }

  private async round(): Promise<void> {
    await Promise.all(this.options.agents.map(a => this.refresh(a.id)))
    const now = this.now()
    const told = this.told()
    const due: (Expiring & { at: number })[] = []
    for (const { id, name } of this.options.agents) {
      const expiresAt = this.dates.get(id)
      const at = expiresAt === undefined ? null : warnAt(expiresAt, now)
      if (expiresAt === undefined || at === null) continue
      const before = told[id]
      if (before && expiresAt - before.expiresAt < NEW_LOGIN_MS && before.at <= at) continue
      due.push({ id, name, expiresAt, at })
    }
    if (!due.length || !(await this.options.tell(expiryText(due, now), due))) return
    for (const { id, expiresAt, at } of due) told[id] = { expiresAt, at }
    writeFileSync(this.options.file, JSON.stringify(told, null, 2))
    this.log(`told the admins: ${due.map(d => `${d.id} until ${new Date(d.expiresAt).toISOString()}`).join(', ')}`)
  }

  private told(): Told {
    try {
      return JSON.parse(readFileSync(this.options.file, 'utf8')) as Told
    } catch {
      return {}
    }
  }
}
