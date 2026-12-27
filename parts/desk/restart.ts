/**
 * Starting the next session after a handoff. The desk's process ends and a new one starts, so each
 * session has a clean one, but the container stays: whatever the agent started detached (a render, a
 * server, its agent-start.d programs) keeps running. The entrypoint (agent-entrypoint.sh) starts the
 * desk again when it exits with RESTART; any other exit ends the container.
 */

import { readdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { basename } from 'path'

/** The exit code that asks for a fresh session: a handoff was written. agent-entrypoint.sh knows it too. */
export const RESTART = 75

/** What the fresh session is told, when its container is the one the last session ran in. */
export const KEPT_RUNNING =
  "Your container kept running, so what your last session started detached may still be running: check before you start any of it again. That session's background agents and background commands ended with it."

/** The processes a process started itself and that still run (not what they started in turn). */
export function childrenOf(pid: number): number[] {
  const children: number[] = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      // "pid (name) state ppid …": the name can hold anything, so read from its last bracket
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (Number(parent) === pid && state !== 'Z') children.push(Number(name))
    } catch {} // gone meanwhile
  }
  return children
}

/**
 * Whether a Claude Code or Codex runs in this home, whoever started it (an agent can, detached). One
 * with another home writes its transcripts there.
 */
export function harnessRuns(home = homedir()): boolean {
  return readdirSync('/proc').some(name => {
    if (!/^\d+$/.test(name)) return false
    try {
      // itself, or a script its interpreter runs
      return (
        readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').slice(0, 2).some(arg => /^\.?(claude|codex)(-wrapped)?$/.test(basename(arg))) &&
        readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(`HOME=${home}`)
      )
    } catch {
      return false // gone meanwhile
    }
  })
}

/**
 * Waits for these processes to end, and kills what is left after `ms`. The harness was asked to
 * close; two of them must never run in one home.
 */
export async function ended(pids: number[], ms: number): Promise<void> {
  const left = () => {
    const now = childrenOf(process.pid)
    return pids.filter(pid => now.includes(pid))
  }
  const deadline = Date.now() + ms
  while (left().length && Date.now() < deadline) await Bun.sleep(50)
  for (const pid of left()) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}
