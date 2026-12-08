/**
 * Remote Control for a headless session. `--remote-control` is for interactive sessions only, so
 * the host asks the CLI inside its session to run its own Remote Control bridge, the one `--rc`
 * uses, through the Agent SDK's `Query.enableRemoteControl()`. Everything the app can do then works
 * as it does with `--rc`: messages and images, stop, model and effort, permission mode, slash
 * commands. The CLI puts what is typed in the app straight into the session's queue; the host sees
 * those turns in the lifecycle frames like any other.
 *
 * The method exists in the SDK but is not in its type declarations (asked for in
 * anthropics/claude-agent-sdk-typescript#460), so remote-control.test.ts checks that it is still
 * there, to fail loudly if it goes. The session in the app is kept across restarts: the host
 * reattaches to the one it made, and asks the CLI to keep it when the process exits.
 */

import type { Store } from '@wstack/common/store.ts'

type Enabled = { bridge_session_id?: string; session_url?: string }
export type RemoteControllable = {
  enableRemoteControl(enabled: boolean, name?: string, options?: { reattachSessionId?: string; keepSessionOnExit?: boolean }): Promise<Enabled>
  renameSession?(title: string): Promise<void>
}

/** Whether turning it on failed for good: a login that cannot do Remote Control (a setup token, not a claude.ai sign-in). */
export function hopeless(error: unknown): boolean {
  return /\/login|not logged in|subscription/i.test(String(error instanceof Error ? error.message : error))
}

/**
 * Turns Remote Control on under `name`, reattaching to the agent's session in the app if it has one.
 * true: on. false: failed, worth another try. 'never': cannot work here, so not tried again.
 */
export async function enableRemoteControl(session: unknown, store: Store, name: string, log: (line: string) => void, fresh = false): Promise<boolean | 'never'> {
  const s = session as Partial<RemoteControllable>
  if (typeof s.enableRemoteControl !== 'function') {
    log('remote control: this Agent SDK has no enableRemoteControl(); the session is not in the app')
    return 'never'
  }
  // a session that starts afresh after every handoff gets a new Remote Control session each time,
  // named when it is made, and the old one ends with its process
  const prior = fresh ? undefined : store.getFact('rc_session') || undefined
  try {
    const result = await s.enableRemoteControl(true, name, { keepSessionOnExit: !fresh, ...(prior ? { reattachSessionId: prior } : {}) })
    if (result?.bridge_session_id) store.setFact('rc_session', result.bridge_session_id)
    // names a new session after the agent. A session Claude Code resumes with the conversation
    // (the usual case: it keeps the Remote Control session that conversation had) keeps the name
    // it was made with; renaming it from here does not change what the app shows, renaming it in
    // the app does
    await s.renameSession?.(name).catch(e => log(`remote control: could not rename the session (${e})`))
    log(`remote control: on as "${name}", ${result?.session_url ?? 'no url given'}${prior && prior === result?.bridge_session_id ? ' (reattached)' : ''}`)
    return true
  } catch (e) {
    // the session it had may be gone in the app: forget it, so the next try makes a new one
    if (prior) store.setFact('rc_session', '')
    log(`remote control: could not turn it on (${e instanceof Error ? e.message : e})`)
    if (hopeless(e)) {
      log('remote control: this login cannot do Remote Control (it needs a claude.ai sign-in, not a setup token); not trying again')
      return 'never'
    }
    return false
  }
}
