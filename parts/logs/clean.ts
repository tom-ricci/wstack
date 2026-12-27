/**
 * What is taken out of a line before it is kept: files as base64 and the thinking blocks'
 * signatures (big, and nothing to read), and what looks like a credential. The last is a net for
 * the well-known kinds, not a promise: treat the logs as holding whatever the agents printed.
 */

/**
 * Any run this long without a space, a dot or a quote is a file, wherever it is: Claude Code has it
 * in a field of its own, Codex in a data: URL or inside a tool's output as text, and a part of a
 * line too long to send whole (ship-logs.ts) starts in the middle of one.
 */
const BASE64 = /[A-Za-z0-9+/_=-]{1000,}/g
/** The same for the store, whose expressions repeat a thing 1000 times at most. */
export const STORED_BASE64 = '[A-Za-z0-9+/_=-]{1000}[A-Za-z0-9+/_=-]*'
const SIGNATURE = /"signature":"[^"]{100,}"/g

const CREDENTIALS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}/g,
  /\bsbk_[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{20,}/g,
  /\bA[KS]IA[A-Z0-9]{16}\b/g,
  // a Discord bot's token
  /\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----/gs,
]

export function clean(line: string): string {
  let out = line
  // before BASE64, which would leave a note where a signature was
  out = out.replace(SIGNATURE, '"signature":""')
  if (out.length > 1000) out = out.replace(BASE64, data => `[${Math.floor((data.length * 3) / 4)} bytes left out]`)
  for (const pattern of CREDENTIALS) out = out.replace(pattern, '[credential left out]')
  return out
}
