/**
 * Asks Claude Code itself what state this agent's session is in, through `claude agents --json`,
 * which lists every live session with whether it is busy, idle, or waiting on something at its
 * terminal. That is exact where hooks and silence only allow a guess.
 */

import { readFileSync } from 'fs'

export type Probe = {
  status: 'busy' | 'waiting' | 'idle'
  /** What a waiting session waits for, in Claude Code's words: "dialog open", "permission prompt", "input needed". */
  waitingFor?: string
}

type Listed = { pid?: number; cwd?: string; status?: string; waitingFor?: string | null }

/** This process's ancestors, nearest first: the session that started this server is among them. */
function ancestors(): number[] {
  const out: number[] = []
  let pid = process.ppid
  for (let i = 0; i < 12 && pid > 1; i++) {
    out.push(pid)
    try {
      // /proc/<pid>/stat: "pid (name) state ppid ..."; the name may hold spaces and brackets
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    } catch {
      break
    }
  }
  return out
}

/** Picks this agent's session out of the listing: the one that is an ancestor of this process. */
export function pick(listed: Listed[], pids: number[]): Probe | null {
  const mine = listed.find(a => typeof a.pid === 'number' && pids.includes(a.pid))
  if (!mine || (mine.status !== 'busy' && mine.status !== 'waiting' && mine.status !== 'idle')) return null
  return { status: mine.status, waitingFor: mine.waitingFor ?? undefined }
}

export async function probeSession(): Promise<Probe | null> {
  try {
    const proc = Bun.spawn(['claude', 'agents', '--json', '--all'], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' })
    const timer = setTimeout(() => proc.kill(), 10_000)
    const out = await new Response(proc.stdout).text()
    clearTimeout(timer)
    const listed = JSON.parse(out) as Listed[]
    return Array.isArray(listed) ? pick(listed, ancestors()) : null
  } catch {
    return null
  }
}
