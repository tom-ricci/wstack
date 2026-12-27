/**
 * How full the disk under the agent's home is, on every message an agent gets, beside how much of
 * the plan is used (usage.ts). It is often one disk for the whole office, and when it fills up the
 * node stops its pods, so each agent should see it coming before it writes something big.
 *
 * The numbers are df's: of the space an agent can use, how much is used, rounded up, and how much
 * is left (in the units of `df -h`). They are read as each message is delivered: asking the
 * filesystem costs next to nothing, and a build or a render can use a lot in a few minutes.
 */
import { statfsSync } from 'node:fs'

/** At or past this, the attribute says so: time to hold back and clean up. */
export const DISK_WARN = 80

export type Disk = { bsize: number; blocks: number; bfree: number; bavail: number }

/** The attribute's text, e.g. "77% used, 219 GB free", or null when the disk gives no size. */
export function diskText(d: Disk): string | null {
  const used = d.blocks - d.bfree
  const usable = used + d.bavail
  if (!(usable > 0)) return null
  const pct = Math.ceil((used / usable) * 100)
  const free = (d.bavail * d.bsize) / 1024 ** 3
  const warn = pct >= DISK_WARN ? `; over ${DISK_WARN}%: write nothing big, and clean up what you made and no longer need` : ''
  return `${pct}% used, ${free < 10 ? free.toFixed(1) : Math.round(free)} GB free${warn}`
}

/** Reads the disk that holds path. One that can't be read leaves the attribute out, and is logged once. */
export function diskReader(path: string, log: (line: string) => void = () => {}, read: (path: string) => Disk = p => statfsSync(p)): () => string | null {
  let failed = false
  return () => {
    try {
      const text = diskText(read(path))
      failed = false
      return text
    } catch (e) {
      if (!failed) log(`disk: could not read it (${e})`)
      failed = true
      return null
    }
  }
}
