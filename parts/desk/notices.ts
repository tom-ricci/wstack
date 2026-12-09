/**
 * What changed since the desk last started, told to the agent as one local message: the office
 * was updated (a new version, with its patch notes), the machine restarted (a new boot id), or,
 * when neither, the agent itself was restarted without asking for it (its pod deleted, a crash).
 *
 * The desk keeps what it saw last in its state dir (seen.json). A restart the desk chose itself (a
 * fresh start, a handoff, a handoff as its pod stops) leaves the marker planned-exit, and says nothing:
 * the agent is told about those elsewhere.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'

/** What the desk saw at a start. */
export type Seen = { version?: string; bootId?: string }

/** The longest patch notes put in a notice; the rest is in the changelog. */
const NOTES_LIMIT = 1500

/**
 * The notices for this start: `last` is what the previous start saw (null: there was none),
 * `now` what this one sees, `planned` whether the last exit was the desk's own.
 */
export function decideNotices(last: Seen | null, now: Seen, planned: boolean, notes: string | null = null): string[] {
  // the first start: nothing to compare with
  if (last === null) return []
  const out: string[] = []
  const updated = !!now.version && !!last.version && now.version !== last.version
  const rebooted = !!now.bootId && !!last.bootId && now.bootId !== last.bootId
  if (updated) out.push(notes ? `The office was updated to ${now.version}:\n\n${notes}` : `The office was updated to ${now.version}.`)
  if (rebooted) out.push('Your machine restarted: whatever you had running (background jobs, tmux) is gone, and your files outside your home are as the image has them.')
  if (!updated && !rebooted && !planned) out.push('You were restarted: whatever you had running (background jobs, tmux) is gone.')
  return out
}

/**
 * The patch notes from `version` down to (not including) `since`, out of a changelog whose
 * versions are headings, newest first (`## 1.2.0`, `## [1.2.0] - 2027-01-01`, `## v1.2.0`).
 * Null when the changelog doesn't have that version.
 */
export function patchNotes(changelog: string, version: string, since?: string): string | null {
  const lines = changelog.split('\n')
  const heading = (line: string): { level: number; version: string } | null => {
    const m = /^(#{1,3})\s+\[?v?([0-9][^\]\s]*)\]?/.exec(line)
    return m ? { level: m[1]!.length, version: m[2]! } : null
  }
  const start = lines.findIndex(l => heading(l)?.version === version)
  if (start < 0) return null
  const level = heading(lines[start]!)!.level
  // what follows, up to the version seen last (versions skipped in between come along), or when
  // that isn't in the changelog, up to the next version; never past a heading above the versions
  const after = (test: (line: string) => boolean) => {
    const i = lines.findIndex((l, i) => i > start && test(l))
    return i < 0 ? lines.length : i
  }
  const above = after(l => /^#+\s/.test(l) && l.match(/^#+/)![0].length < level)
  const seen = since === undefined ? lines.length : after(l => heading(l)?.level === level && heading(l)?.version === since)
  const next = after(l => heading(l)?.level === level)
  const end = Math.min(above, seen < lines.length ? seen : next)
  const text = lines.slice(start, end).join('\n').trim()
  if (!text) return null
  return text.length > NOTES_LIMIT ? `${text.slice(0, NOTES_LIMIT).trimEnd()}\n…(more in the changelog)` : text
}

const PLANNED = 'planned-exit'

/** Marks the coming exit as the desk's own, so the next start doesn't say "You were restarted". */
export function markPlannedExit(stateDir: string): void {
  try {
    writeFileSync(join(stateDir, PLANNED), String(Date.now()))
  } catch {}
}

const read = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * This start's notices, and what it saw recorded for the next. Reads the office version (from
 * the chart), the machine's boot id, and the changelog the image carries.
 */
export function startNotices(options: { stateDir: string; version?: string; bootIdFile?: string; changelog?: string }): string[] {
  const file = join(options.stateDir, 'seen.json')
  let last: Seen | null = null
  const raw = read(file)
  if (raw !== null) {
    try {
      last = JSON.parse(raw) as Seen
    } catch {
      last = {}
    }
  }
  const now: Seen = {
    version: options.version || undefined,
    bootId: read(options.bootIdFile ?? '/proc/sys/kernel/random/boot_id')?.trim() || undefined,
  }
  const plannedFile = join(options.stateDir, PLANNED)
  const planned = existsSync(plannedFile)
  rmSync(plannedFile, { force: true })
  let notes: string | null = null
  if (now.version && last?.version && now.version !== last.version) {
    const changelog = read(options.changelog ?? '/opt/wstack/CHANGELOG.md')
    if (changelog) notes = patchNotes(changelog, now.version, last.version)
  }
  // what is not known now (no version given) stays as it was
  writeFileSync(file, JSON.stringify({ ...last, ...Object.fromEntries(Object.entries(now).filter(([, v]) => v !== undefined)) }))
  return decideNotices(last, now, planned, notes)
}
