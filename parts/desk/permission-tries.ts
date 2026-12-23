/**
 * What the harness's check flags goes back to the agent first, to say it again more simply, and
 * reaches the admins only once that hasn't worked. Most of what is flagged is a harmless step
 * inside a command too long or too clever to judge, and nobody should have to read those.
 *
 * Tries are counted for the session and each of its subagents on their own. Calls made together (in
 * one message of the model's) are one try: the agent hasn't heard about the first when it makes the
 * last. The count starts over when an admin has answered, when the turn ends, and after a pause.
 */

/** This long without a flagged step: whatever is flagged next is something else. */
const PAUSE_MS = 10 * 60_000

export class PermissionTries {
  private readonly byAgent = new Map<string, { count: number; step?: string; at: number }>()

  constructor(
    /** How often a flagged step goes back to the agent before an admin is asked. 0: never. */
    readonly max: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** A step was flagged: which try this was, or null when it is the admins' turn. */
  next(agent = '', step?: string): number | null {
    const last = this.byAgent.get(agent)
    const before = last && this.now() - last.at < PAUSE_MS ? last : undefined
    const count = before && step !== undefined && before.step === step ? before.count : (before?.count ?? 0) + 1
    // past the last try it stays there, so what comes while a card waits is a card too
    this.byAgent.set(agent, { count, step, at: this.now() })
    return count > this.max ? null : count
  }

  /** An admin answered this agent: what it does next is judged afresh. */
  answered(agent = ''): void {
    this.byAgent.delete(agent)
  }

  /** The turn ended. */
  clear(): void {
    this.byAgent.clear()
  }
}

/** What the agent is told instead of an answer. */
export function tryAgain(count: number, max: number, why?: string): string {
  const last = count === max
  return [
    `This did not run. The permission check flagged it${why ? `: ${why.slice(0, 500)}` : '.'}`,
    `No person has seen it yet, and most flagged steps don't need one. Do it again in a simpler, safer form (this was try ${count} of ${max}):`,
    '- One plain command per call. No long chains or pipelines, nested quotes, inline scripts, or command substitution.',
    '- Leave out what makes it unsafe: deleting or overwriting more than you must, force flags, secrets, changes to permissions or settings, anything outside your own folders.',
    "- Don't disguise a step to get it past the check. If one step really is risky, run that step on its own and as plainly as you can, so it can be judged for what it is.",
    last
      ? "Don't stop here if you still need it: make the call once more, in its plainest form. If the check flags that one too, an admin is asked, and the call waits for their answer."
      : `If you still need it, keep trying: after ${max} tries an admin is asked, and the call waits for their answer.`,
  ].join('\n')
}

/** How many tries WSTACK_PERMISSION_RETRIES gives: 5 unless it says a whole number. */
export function retriesOf(value: string | undefined): number {
  return value && /^[0-9]+$/.test(value) ? Number(value) : 5
}
