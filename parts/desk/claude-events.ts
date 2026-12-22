/** A Claude Code session's output (the Agent SDK's messages), as the desk's SessionEvents. */

import type { SessionEvent } from './harness.ts'

type RateLimitInfo = { status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number; overageStatus?: string }

export function claudeEvents(m: unknown): SessionEvent[] {
  const message = m as {
    type?: string
    subtype?: string
    command_uuid?: string
    state?: string
    errors?: string[]
    error?: string
    is_error?: boolean
    result?: string
    stop_reason?: string | null
  }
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
    if (message.subtype !== 'success') {
      return [{ type: 'turn-end', ok: false, error: `${message.subtype}${message.errors?.length ? `: ${message.errors.join('; ')}` : ''}` }]
    }
    // an API error (a refusal among them) ends the turn as a "success" that is an error: the
    // result is the error's text. Taken for a turn that went well, the session would go on with
    // the refused message still in its context, and be refused again at every turn after
    if (message.is_error || message.stop_reason === 'refusal' || /^API Error\b/.test(message.result ?? '')) {
      const said = (message.result ?? '').trim().slice(0, 500)
      return [{ type: 'turn-end', ok: false, error: [message.stop_reason === 'refusal' ? 'refusal' : 'error', said].filter(Boolean).join(': ') }]
    }
    return [{ type: 'turn-end', ok: true }]
  }
  if (message.type === 'assistant' || message.type === 'user') {
    return [{ type: 'activity', ...(message.error === 'rate_limit' ? { rateLimited: true } : {}) }]
  }
  return []
}

/** The ids of the tool calls in a message of the model's. */
export function toolCalls(m: unknown): string[] {
  const message = m as { type?: string; message?: { id?: string; content?: unknown } }
  if (message.type !== 'assistant' || !message.message?.id || !Array.isArray(message.message.content)) return []
  return (message.message.content as { type?: string; id?: string }[]).flatMap(c => (c.type === 'tool_use' && c.id ? [c.id] : []))
}
