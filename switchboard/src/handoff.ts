/**
 * Handoff instead of compaction, for a headless agent (host.ts). A session is never compacted:
 * before its context fills, the agent writes a handoff note and the host starts a fresh session
 * that reads it first. Compaction summarizes at whatever moment the window fills, and the
 * summaries drop what the agent was told about how to work more than what it was working on
 * (arXiv 2610.31778); a handoff is the same summary, written on purpose, by the agent.
 *
 * - At turn end, once the context is past `softRatio` of the auto-compact threshold: ask for the
 *   handoff, and restart when it is written.
 * - Mid-turn, past `hardRatio`: interrupt the turn first, then the same.
 * - If auto-compaction is about to happen anyway (one step jumped past both marks), the PreCompact
 *   hook blocks it and the same happens at once; compaction starts at a buffer below the hard
 *   limit, so there is room to write the note. A compaction someone asked for (/compact) goes on.
 *
 * A fresh session after a handoff is told to read it. One after a restart nobody planned (a crash,
 * a rebuild) is told the last handoff is stale: the session went on after it was written.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'

export type HandoffOptions = {
  stateDir: string
  softRatio?: number
  hardRatio?: number
  /** How long the agent gets to write it before the host restarts anyway. */
  writeTimeoutMs?: number
  /**
   * A size at which to hand off whatever the window: with a 1M-token window the compaction
   * threshold is near 1M, far past where long contexts start to lose quality. 0: the ratios only.
   * Mid-turn, the hard mark is a quarter above it.
   */
  atTokens?: number
}

type Phase = 'running' | 'asked' | 'restarting'

export class Handoff {
  readonly file: string
  private readonly plannedMarker: string
  private phase: Phase = 'running'
  private askedAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly soft: number
  private readonly hard: number
  private readonly writeTimeoutMs: number

  constructor(
    private readonly options: HandoffOptions,
    private readonly actions: {
      /** Hand the agent a message (the host's send, as a local message). */
      send(text: string): void
      /** Stop the turn the session is taking. */
      interrupt(): Promise<void>
      /** End this process so that the container starts a fresh session. */
      restart(reason: string): void
      log(line: string): void
      now?(): number
    },
  ) {
    this.file = join(options.stateDir, 'handoff.md')
    this.plannedMarker = join(options.stateDir, 'handoff-planned')
    this.soft = options.softRatio ?? 0.7
    this.hard = options.hardRatio ?? 0.9
    this.writeTimeoutMs = options.writeTimeoutMs ?? 10 * 60_000
    mkdirSync(options.stateDir, { recursive: true })
  }

  private now(): number {
    return this.actions.now?.() ?? Date.now()
  }

  /**
   * What the fresh session is told first: read the handoff, and whether it is current (the
   * last session ended by writing it) or stale (it went on after, and stopped unplanned).
   */
  startNotice(): string | null {
    if (!existsSync(this.file)) return null
    const written = new Date(statSync(this.file).mtimeMs).toISOString()
    const planned = existsSync(this.plannedMarker)
    if (planned) renameSync(this.plannedMarker, `${this.plannedMarker}.done`)
    return planned
      ? `This is a fresh session. Your previous one ended by writing a handoff for you, at ${written}: read ${this.file} first, and carry on from it.`
      : `This is a fresh session after a restart nobody planned (a crash or a rebuild). Your last handoff, at ${this.file}, was written at ${written}, and your previous session went on working after it, so it is stale: read it first, and check what it does not cover before relying on it.`
  }

  /** The context's size in tokens and the auto-compact threshold, after a step; busy: a turn is running. */
  async onUsage(tokens: number, threshold: number, busy: boolean): Promise<void> {
    if (this.phase !== 'running' || threshold <= 0) return
    // as a share of the threshold, counting a set size as reaching the soft mark
    const at = this.options.atTokens ?? 0
    const ratio = Math.max(tokens / threshold, at > 0 ? (tokens / at) * this.soft : 0)
    if (busy && ratio >= this.hard) {
      this.actions.log(`handoff: context at ${Math.round(ratio * 100)}% of its hand-off mark mid-turn; interrupting for a handoff`)
      await this.actions.interrupt()
      this.ask('Your context is nearly full, so your turn was stopped')
    } else if (!busy && ratio >= this.soft) {
      this.actions.log(`handoff: context at ${Math.round(ratio * 100)}% of its hand-off mark; asking for a handoff`)
      this.ask('Your context is filling up')
    }
  }

  /**
   * The PreCompact hook. An automatic compaction is blocked and turned into a handoff; one a
   * person asked for goes ahead.
   */
  async onPreCompact(trigger: 'auto' | 'manual'): Promise<{ decision: 'block'; reason: string } | Record<string, never>> {
    if (trigger === 'manual') return {}
    if (this.phase === 'running') {
      this.actions.log('handoff: blocked an automatic compaction; interrupting for a handoff')
      await this.actions.interrupt()
      this.ask('Your context is full, so your turn was stopped')
    }
    return { decision: 'block', reason: 'switchboard hands off to a fresh session instead of compacting' }
  }

  private ask(why: string): void {
    this.phase = 'asked'
    this.askedAt = this.now()
    this.actions.send(
      [
        `${why}. Before anything else, write your handoff to ${this.file}, then end your turn: the next session starts from it, with none of this conversation.`,
        'Write it for yourself, as one who knows nothing of this session:',
        '- what you are working on and where it stands, as a JSON list of tasks ({ "task", "status", "next" });',
        '- what you promised whom, and where (chat, thread, PR);',
        '- rules, decisions and constraints you were given in this conversation that are not already in your instructions or memory, in their own words where they matter;',
        '- files, branches and links you will need;',
        '- what you would do next.',
        'Keep what you already keep in memory files there; the handoff is for the rest.',
      ].join('\n'),
    )
    // if the note never comes, restart anyway: the next session is told the handoff is stale
    this.timer = setTimeout(() => this.finish(false), this.writeTimeoutMs)
  }

  /** A turn ended. If a handoff was asked for and has been written since, restart. */
  onTurnEnd(): void {
    if (this.phase !== 'asked') return
    if (existsSync(this.file) && statSync(this.file).mtimeMs >= this.askedAt) this.finish(true)
  }

  private finish(written: boolean): void {
    if (this.phase === 'restarting') return
    this.phase = 'restarting'
    if (this.timer) clearTimeout(this.timer)
    if (written) writeFileSync(this.plannedMarker, String(this.now()))
    this.actions.log(written ? 'handoff: written; restarting fresh' : 'handoff: not written in time; restarting fresh anyway')
    this.actions.restart(written ? 'handoff' : 'handoff not written')
  }

  /** The note as written, for tests and logs. */
  read(): string | null {
    return existsSync(this.file) ? readFileSync(this.file, 'utf8') : null
  }
}
