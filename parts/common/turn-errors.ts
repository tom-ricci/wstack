/**
 * What a failed turn's error says about the agent: read by the manager (restart it fresh, tell an
 * admin it is signed out) and by the desk (a shutdown's handoff that cannot be written).
 */

/**
 * Whether an error is one that a new conversation cures: a request the model refuses or cannot
 * take. Claude Code words a refusal more than one way, and tags some with their category
 * ("[cyber]", "[bio]"); any of them stays in the conversation and is refused again every turn.
 */
export function curedByFreshStart(error: string | undefined): boolean {
  return /invalid_request|safeguard|refus|usage policy|flagged|\[(cyber|bio)\]|\bcyber/i.test(error ?? '')
}

/** Whether a failed turn means the agent is no longer signed in (its login lapsed, or was never made). */
export function signedOut(error: string | undefined): boolean {
  return /unauthori[sz]ed|not logged in|please run \/login|authentication_(error|failed)|oauth token (has )?expired|login (has )?(expired|reached its time limit)|invalid api key|\b401\b/i.test(error ?? '')
}
