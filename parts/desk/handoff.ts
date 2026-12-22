/**
 * Handoffs for a headless agent (host.ts): before its context gets long, the agent writes a handoff
 * note and the host starts a fresh session that reads it first. Compaction summarizes at whatever
 * moment the window fills, and its summaries drop what the agent was told about how to work more
 * than what it was working on (arXiv 2610.31778); a handoff is the same summary, written on purpose,
 * by the agent. Compaction stays on as the safety net, so the window is never at risk:
 *
 * - Past the first mark (80% of the model's context window): at the end of the turn, ask for a
 *   handoff, and restart once it is written. The marks follow the window, whatever the model.
 * - Past the second mark (90%) mid-turn: interrupt, then the same.
 * - Idle for 50 minutes with at least 200k tokens: the same, while the prompt cache (an hour) is
 *   still warm, so writing the note is cheap. Claude Code would otherwise compact such a
 *   conversation itself at about that moment ("idleCompaction"), so the host turns that off and
 *   this takes its place: a note the agent writes instead of a summary.
 * - After a compaction: if no handoff was written for the open request, ask again (the request may
 *   have been summarized away); if one was, ask the agent to check whether anything new needs
 *   adding to it.
 *
 * Each request has an id, and its note is written to handoffs/<id>.md, so the host knows which
 * request a note answers and which is the latest. A fresh session reads the latest, told it is
 * current: the last session ended by writing it.
 *
 * A restart that did not come from a handoff (a deploy, a rebuild, a crash) would lose whatever
 * happened since the last note. So the host resumes that conversation once and asks for a handoff
 * at once, and the fresh session after it starts from a current note. Only once: if the resumed
 * session stops again before writing one (it may be what crashes), the next start is fresh, told
 * the latest note may be stale. A fresh start the manager asked for is never resumed.
 *
 * The pod shutting down (drain: Kubernetes sent SIGTERM, for an upgrade, a restart or a node
 * going down): the same request, told why, and once the note is written the process ends instead
 * of restarting, and the pod goes. Its grace period (the chart's shutdownSeconds) covers the turn
 * running and the note. See docs/design.md, "Upgrades that wait for the agents".
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { signedOut } from '@wstack/common/turn-errors.ts'

/** How much older than its request a note's mtime may look (see written()). */
const MTIME_SLACK_MS = 1000

export type HandoffOptions = {
  stateDir: string
  /** The first mark, as a share of the model's context window (0.3: 300k of a 1M window). */
  softRatio?: number
  /** The second mark, mid-turn (0.4). */
  hardRatio?: number
  /** How long the agent gets to write it before the host restarts anyway. */
  writeTimeoutMs?: number
  /**
   * When the pod is shutting down: how long the turn running and the note get before the turn is
   * stopped, then how long the note gets after that (each half of the pod's grace period, less a
   * margin; at most writeTimeoutMs).
   */
  drainStepMs?: number
  /** Idle this long, with at least idleTokens of context: ask for it (50 min, 200k). */
  idleMs?: number
  idleTokens?: number
}

type Phase = 'running' | 'asked' | 'restarting' | 'stopping'

export class Handoff {
  readonly dir: string
  private readonly plannedMarker: string
  private readonly resumedMarker: string
  private phase: Phase = 'running'
  private id: string | null = null
  private askedAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly soft: number
  private readonly hard: number
  private readonly writeTimeoutMs: number
  private readonly drainStepMs: number
  private readonly idleMs: number
  private readonly idleTokens: number
  private tokens = 0
  private turnEndedAt: number | null = null
  /** A turn is being stopped to ask for a handoff. */
  private interrupting = false
  /** The pod is shutting down: once the note is written, stop instead of restarting. */
  private draining = false

  constructor(
    options: HandoffOptions,
    private readonly actions: {
      /** Hand the agent a message (the host's send, as a local message). */
      send(text: string): void
      /** Stop the turn the session is taking. */
      interrupt(): Promise<void>
      /** End this process so that the container starts a fresh session. */
      restart(reason: string): void
      /** End the session and this process: the pod is going away. */
      stop?(written: boolean): void
      log(line: string): void
      now?(): number
    },
  ) {
    this.dir = join(options.stateDir, 'handoffs')
    this.plannedMarker = join(options.stateDir, 'handoff-planned')
    this.resumedMarker = join(options.stateDir, 'handoff-resumed')
    this.soft = options.softRatio ?? 0.8
    this.hard = options.hardRatio ?? 0.9
    this.writeTimeoutMs = options.writeTimeoutMs ?? 10 * 60_000
    this.drainStepMs = Math.min(options.drainStepMs ?? this.writeTimeoutMs, this.writeTimeoutMs)
    this.idleMs = options.idleMs ?? 50 * 60_000
    this.idleTokens = options.idleTokens ?? 200_000
    mkdirSync(this.dir, { recursive: true })
  }

  private now(): number {
    return this.actions.now?.() ?? Date.now()
  }

  /** A handoff is asked for, or under way: the turn ending now may be the one that writes it. */
  get pending(): boolean {
    return this.phase !== 'running' || this.interrupting
  }

  /** The file a request's note goes to. */
  file(id: string): string {
    return join(this.dir, `${id}.md`)
  }

  /** The newest note, by id (ids sort by time). */
  latest(): string | null {
    const ids = readdirSync(this.dir).filter(f => /^h-\d{8}-\d{6}(-\d+)?\.md$/.test(f)).sort()
    return ids.length ? join(this.dir, ids.at(-1)!) : null
  }

  /**
   * Whether the note asked for has been written since. The kernel stamps files with its coarse
   * clock, which can trail Date.now() by a tick, so a note written within a millisecond of the
   * request (the VM test's stub does) looks a little older than it: a second's slack. Each request
   * has a new id whose file did not exist when it was asked, so the slack lets in nothing stale.
   */
  private written(): boolean {
    return this.id !== null && existsSync(this.file(this.id)) && statSync(this.file(this.id)).mtimeMs >= this.askedAt - MTIME_SLACK_MS
  }

  /** Whether the last session ended by writing the latest note. */
  private planned(): boolean {
    const file = this.latest()
    return file !== null && existsSync(this.plannedMarker) && readFileSync(this.plannedMarker, 'utf8').trim() === file
  }

  /**
   * Whether this start should resume the last conversation, to have its handoff written before
   * anything is lost: not after a handoff, not when a fresh start was asked for, and not twice in a
   * row. Call once, at start.
   */
  shouldResume(hasConversation: boolean, freshRequested: boolean): boolean {
    const again = existsSync(this.resumedMarker)
    rmSync(this.resumedMarker, { force: true })
    if (this.planned() || freshRequested || !hasConversation || again) return false
    writeFileSync(this.resumedMarker, String(this.now()))
    return true
  }

  /** The resumed session is asked for its handoff before anything else. */
  askAfterResume(): void {
    this.ask('You were restarted by something other than a handoff (a deploy, a rebuild or a crash), and your conversation was resumed so that nothing in it is lost')
  }

  /**
   * What the fresh session is told first: read the latest handoff, and whether it is current (the
   * last session ended by writing it) or stale (it went on after, and stopped unplanned).
   */
  startNotice(): string | null {
    const file = this.latest()
    if (!file) return null
    const planned = this.planned()
    if (planned) writeFileSync(this.plannedMarker, '')
    const notice = planned
      ? `This is a fresh session. Your previous one ended by writing a handoff for you: read ${file} first, and carry on from it.`
      : `This is a fresh session after a restart that did not come from a handoff (a deploy, a rebuild or a crash). Your latest handoff is ${file}, and your previous session went on after writing it, so it may be stale: read it first, and check what it does not cover before relying on it.`
    return notice
  }

  /**
   * The pod is shutting down: write a handoff, then stop. The request waits behind the turn
   * running, if any; a handoff already asked for is asked again, told why, under a new id. False
   * when there is nothing to wait for (a restart is already under way), so the caller ends now.
   */
  drain(): boolean {
    if (this.phase === 'restarting' || this.phase === 'stopping') return false
    if (this.draining) return true
    this.draining = true
    if (this.timer) clearTimeout(this.timer)
    this.actions.log('handoff: the pod is shutting down; asking for a handoff, then stopping')
    this.ask(
      'Your pod is shutting down (wstack is being updated, you are being restarted, or the machine is going down), and this session ends in a few minutes. Save your work first: commit or push what should survive, write down what is only in your head, and get it ready to be picked up again once you are running',
      [
        'Once you write your handoff, your session ends: anything you do after it might not be saved.',
        'Messages that come in meanwhile wait for you, and you get them after the restart.',
      ].join('\n'),
    )
    // no note by the first deadline: the turn is stopped and the agent asked again; by the
    // second, it stops anyway
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.press(), this.drainStepMs)
    return true
  }

  /** The first deadline for a shutdown's handoff passed without a note: stop the turn and ask again. */
  private async press(): Promise<void> {
    if (this.phase !== 'asked' || !this.draining) return
    if (this.written()) return this.finish(true)
    this.actions.log('handoff: no note yet for the shutdown; interrupting and asking again')
    await this.actions.interrupt()
    this.actions.send(
      `Your turn was stopped: your pod is shutting down, and you have not written your handoff yet. Write it now to ${this.file(this.id!)}, as asked above, then end your turn. In ${Math.max(1, Math.round(this.drainStepMs / 60_000))} minutes your session ends whether it is written or not.`,
    )
    this.timer = setTimeout(() => this.finish(this.written()), this.drainStepMs)
  }

  /** The context's size in tokens and the model's context window, after a step; busy: a turn is running. */
  async onUsage(tokens: number, window: number, busy: boolean): Promise<void> {
    this.tokens = tokens
    if (this.phase !== 'running' || window <= 0) return
    const ratio = tokens / window
    if (busy && ratio >= this.hard) {
      this.actions.log(`handoff: past the second mark mid-turn (${tokens} of ${window} tokens); interrupting for a handoff`)
      this.interrupting = true
      try {
        await this.actions.interrupt()
      } finally {
        this.interrupting = false
      }
      this.ask('Your context is getting long, so your turn was stopped')
    } else if (!busy && ratio >= this.soft) {
      this.actions.log(`handoff: past the first mark (${tokens} of ${window} tokens); asking for a handoff`)
      this.ask('Your context is getting long')
    }
  }

  /**
   * A compaction just happened (the safety net). Without a note for the open request, ask again,
   * since the request may have been summarized away; with one, ask the agent to check it is
   * complete; with no request open, ask for one.
   */
  onCompacted(): void {
    if (this.phase === 'restarting' || this.phase === 'stopping') return
    if (this.phase === 'asked' && this.written()) {
      this.actions.log(`handoff: compacted after ${this.id} was written; asking the agent to check it`)
      this.actions.send(
        `Your conversation was just compacted. You had already written your handoff ${this.file(this.id!)}: check whether anything new since needs adding to it, add it, then end your turn.`,
      )
      return
    }
    this.actions.log(this.phase === 'asked' ? `handoff: compacted before ${this.id} was written; asking again` : 'handoff: compacted; asking for a handoff')
    if (this.timer) clearTimeout(this.timer)
    this.phase = 'running'
    this.ask('Your conversation was just compacted')
  }

  private newId(): string {
    const d = new Date(this.now())
    const p = (n: number) => String(n).padStart(2, '0')
    const base = `h-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
    let id = base
    for (let n = 2; existsSync(this.file(id)); n++) id = `${base}-${n}`
    return id
  }

  private ask(why: string, after = ''): void {
    this.phase = 'asked'
    this.askedAt = this.now()
    this.id = this.newId()
    const previous = this.latest()
    this.actions.send(
      [
        `${why}. Before anything else, write your handoff ${this.id} to ${this.file(this.id)}, then end your turn: the next session starts from it, with none of this conversation.`,
        'Write it for yourself, as one who knows nothing of this session:',
        '- what you are working on and where it stands, as a JSON list of tasks ({ "task", "status", "next" });',
        '- what you promised whom, and where (chat, thread, PR);',
        '- rules, decisions and constraints you were given in this conversation that are not already in your instructions or memory, in their own words where they matter;',
        '- files, branches and links you will need;',
        '- what you would do next.',
        `Keep what you already keep in memory files there; the handoff is for the rest.${previous ? ` Your previous handoff, ${previous}, may help as a starting point.` : ''}`,
        ...(after ? [after] : []),
      ].join('\n'),
    )
    // if the note never comes, restart anyway: the next session is told the handoff is stale
    this.timer = setTimeout(() => this.finish(false), this.writeTimeoutMs)
  }

  /**
   * A turn ended (failed: how, with its error; limit: refused for the plan's usage limit). If a
   * handoff was asked for and has been written since, restart. If the pod is shutting down and the
   * turn failed because the agent cannot reach its model at all (signed out, or at its usage
   * limit), no handoff can come: stop now rather than wait out both deadlines.
   */
  onTurnEnd(result: { ok: boolean; error?: string; limit?: boolean } = { ok: true }): void {
    this.turnEndedAt = this.now()
    if (this.phase !== 'asked') return
    if (this.written()) return this.finish(true)
    if (this.draining && !result.ok && (result.limit || signedOut(result.error))) {
      this.actions.log(`handoff: the turn failed (${result.limit ? 'usage limit' : result.error}), so no handoff can be written; stopping now`)
      this.finish(false)
    }
  }

  /**
   * Called every minute or so. Idle long enough with a long context (busy: a turn is running, so
   * not idle): ask for the handoff while the prompt cache is still warm.
   */
  checkIdle(busy: boolean): void {
    if (this.phase !== 'running' || busy || this.turnEndedAt === null) return
    if (this.tokens < this.idleTokens || this.now() - this.turnEndedAt < this.idleMs) return
    this.actions.log(`handoff: idle ${Math.round((this.now() - this.turnEndedAt) / 60_000)} min with ${this.tokens} tokens; asking for a handoff`)
    this.ask('You have been idle for a while with a long conversation, and this is the cheapest moment to hand off')
  }

  private finish(written: boolean): void {
    if (this.phase === 'restarting' || this.phase === 'stopping') return
    if (this.timer) clearTimeout(this.timer)
    if (written) writeFileSync(this.plannedMarker, this.file(this.id!))
    rmSync(this.resumedMarker, { force: true })
    if (this.draining && this.actions.stop) {
      this.phase = 'stopping'
      this.actions.log(written ? `handoff: ${this.id} written; stopping for the shutdown` : `handoff: ${this.id} not written in time; stopping for the shutdown anyway`)
      this.actions.stop(written)
      return
    }
    this.phase = 'restarting'
    this.actions.log(written ? `handoff: ${this.id} written; restarting fresh` : `handoff: ${this.id} not written in time; restarting fresh anyway`)
    this.actions.restart(written ? `handoff ${this.id}` : 'handoff not written')
  }
}
