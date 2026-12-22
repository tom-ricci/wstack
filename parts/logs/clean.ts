/**
 * What is taken out of a line before it is kept: files sent as base64 and the thinking blocks'
 * signatures (big, and nothing to read), and what looks like a credential. The last is a net for
 * the well-known kinds, not a promise: treat the logs as holding whatever the agents printed.
 */

const BASE64 = /"(data|base64)":"([A-Za-z0-9+/_=-]{1000,})"/g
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
  if (out.length > 1000) out = out.replace(BASE64, (_, key: string, data: string) => `"${key}":"[${Math.floor((data.length * 3) / 4)} bytes left out]"`)
  out = out.replace(SIGNATURE, '"signature":""')
  for (const pattern of CREDENTIALS) out = out.replace(pattern, '[credential left out]')
  return out
}
