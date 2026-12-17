/**
 * Pointing an agent at web_read when a page didn't come through. Agents tend to give up on a site
 * (or report it unreachable) instead of trying the office's web_read, so a hook tells them at the
 * moment it happens: a fetch that was refused or came back broken, or a curl that was blocked.
 * Both harnesses use this, Claude Code from its PostToolUse hooks (claude.ts) and Codex from the
 * desk's PostToolUse hook (codex/hook.ts).
 */

/** Told when a page didn't come through, when the office has web_read. */
export const WEB_READ_HINT =
  "That page didn't come through. Before you give up on it or tell anyone the site can't be reached, try the office's web_read tool (mcp__discord__web_read), which reads public pages through a real browser. Report a site as unreachable only after web_read has failed too. It costs a credit, so skip it for a URL that doesn't exist, a page behind a login, or a private address."

// what a block, a bot check or a page that needs JavaScript says
const CHALLENGE = /just a moment|checking your browser|attention required|verify (that )?you are (a )?human|are you a robot|captcha|cf-chl|cloudflare ray id|enable javascript|javascript is (disabled|required)|access denied|request blocked|unusual traffic/i
// a refusal as curl or wget shows it: a status line, curl's -f error, wget's error, or a bare -w code
const REFUSED = /HTTP\/[\d.]+ (401|403|429|503)\b|returned error: (401|403|429|503)\b|ERROR (401|403|429|503)\b|^\s*(401|403|429|503)\s*$/m

/** Whether a WebFetch result looks refused or broken: a block status, a bot check, or next to nothing. */
export function fetchLooksBroken(response: unknown): boolean {
  if (typeof response !== 'object' || response === null) return false
  const r = response as { code?: number; bytes?: number; result?: string }
  if (r.code === 401 || r.code === 403 || r.code === 429 || r.code === 503) return true
  if (typeof r.bytes === 'number' && r.bytes > 0 && r.bytes < 300) return true
  return typeof r.result === 'string' && CHALLENGE.test(r.result)
}

/** Whether a shell command fetched a page with curl or wget and was refused or got a bot check. */
export function curlLooksBlocked(command: unknown, output: unknown): boolean {
  if (typeof command !== 'string' || !/\b(curl|wget)\b/.test(command)) return false
  const text = typeof output === 'string' ? output : typeof output === 'object' && output !== null ? `${(output as { stdout?: string }).stdout ?? ''}\n${(output as { stderr?: string }).stderr ?? ''}` : ''
  return REFUSED.test(text) || CHALLENGE.test(text.slice(0, 20_000))
}
