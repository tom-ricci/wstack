/** A Claude Code session's output (the Agent SDK's messages), as the desk's SessionEvents. */

import type { SessionEvent } from './harness.ts'

type RateLimitInfo = { status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number; overageStatus?: string }

export function claudeEvents(m: unknown): SessionEvent[] {
  const message = m as { type?: string; subtype?: string; command_uuid?: string; state?: string; errors?: string[]; error?: string }
  if (message.type === 'command_lifecycle' && message.command_uuid && message.state) {
    return [{ type: 'lifecycle', uuid: message.command_uuid, state: message.state }]
  }
  if (message.type === 'rate_limit_event') {
    const info = (m as { rate_limit_info?: RateLimitInfo }).rate_limit_info
    if (!info) return []
    const overage = info.overageStatus === 'allowed' || info.overageStatus === 'allowed_warning'
    return [{ type: 'rate-limit', status: info.status, ...(info.resetsAt ? { resetsAt: info.resetsAt * 1000 } : {}), overage }]
  }
  if (message.type === 'result') {
    const ok = message.subtype === 'success'
    return [{ type: 'turn-end', ok, ...(ok ? {} : { error: `${message.subtype}${message.errors?.length ? `: ${message.errors.join('; ')}` : ''}` }) }]
  }
  if (message.type === 'assistant' || message.type === 'user') {
    return [{ type: 'activity', ...(message.error === 'rate_limit' ? { rateLimited: true } : {}) }]
  }
  return []
}
