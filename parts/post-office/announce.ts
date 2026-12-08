/**
 * Patch notes, from the post office, which holds Discord. Two kinds:
 *
 * - wstack's own: the CHANGELOG section of each version the office moves to. Agents are shown it
 *   by their desk after the update (parts/desk/notices.ts); people get it here.
 * - the office's: what its operator changed (a new token, a GPU, a new coworker), as the numbered
 *   patchNotes of the values. Each note is posted for people once and handed to every agent once,
 *   as a local message from "wstack".
 *
 * What was posted last is remembered (announced.json in the post office's folder, and each
 * mailbox's record for its agent), so a note is never posted twice, and a post office that was
 * down meanwhile posts what it missed.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs'
import { patchNotes } from '@wstack/desk/notices.ts'

/** One of the office's notes: numbered upward, never renumbered once posted. */
export type PatchNote = { n: number; text: string }

/** What was posted last: the version whose changelog section went out, and the highest note. */
export type Announced = { version?: string; note?: number }

/** The office's notes above `last`, oldest first, as a list. */
export function notesAfter(notes: PatchNote[], last = 0): { text: string; highest: number } | null {
  const fresh = notes.filter(n => n.n > last && n.text.trim()).sort((a, b) => a.n - b.n)
  if (!fresh.length) return null
  return { text: fresh.map(n => `- ${n.text.trim()}`).join('\n'), highest: fresh.at(-1)!.n }
}

/**
 * What to post for people, given what was posted last (null: never, so only this version's
 * section and every note), and what to remember once it is posted. Null when there is nothing new.
 */
export function announcement(last: Announced | null, now: { version?: string; changelog?: string | null; notes?: PatchNote[] }): { text: string; next: Announced } | null {
  const parts: string[] = []
  const next: Announced = { ...last }
  if (now.version && now.version !== last?.version) {
    const section = now.changelog ? patchNotes(now.changelog, now.version, last?.version) : null
    parts.push(section ? `**wstack ${now.version}**\n${stripHeading(section)}` : `**wstack ${now.version}**`)
    next.version = now.version
  }
  const notes = notesAfter(now.notes ?? [], last?.note ?? 0)
  if (notes) {
    parts.push(`**What changed in the office**\n${notes.text}`)
    next.note = notes.highest
  }
  return parts.length ? { text: parts.join('\n\n'), next } : null
}

/** A changelog section without its own version heading: the post says the version already. */
function stripHeading(section: string): string {
  return section.replace(/^#{1,3}\s+\[?v?[0-9][^\n]*\n+/, '').trim()
}

export function readAnnounced(file: string): Announced | null {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Announced
  } catch {
    return null
  }
}

export function writeAnnounced(file: string, announced: Announced): void {
  writeFileSync(file, JSON.stringify(announced))
}
