/**
 * The rows a transcript's lines make. Each line makes its own, from nothing but itself, with a key
 * of its own, so a line sent twice makes the same rows again and the store keeps one of each. What
 * takes more than one line (a response's blocks, a call and its result) is put together by the
 * store's views (schema.ts).
 *
 * Only Claude Code's lines make rows so far; a Codex line is kept whole in `raw`, and makes its
 * rows once they are written here and DERIVED goes up (logs.ts rebuilds them from `raw`).
 */

import { clean } from './clean.ts'
import { missingIn, nixPackagesOf, programsOf } from './commands.ts'

/** Raise it when these rows change: the collector then makes them again from the raw lines. */
export const DERIVED = 1

/** Where a line is from. at: when, for a line that doesn't say (the file's last change, in ms). */
export type Source = { agent: string; harness: string; file: string; offset: number; at: number }

type Row = Record<string, unknown>
export type Rows = { raw: Row[]; blocks: Row[]; tool_calls: Row[]; tool_starts: Row[]; tool_results: Row[]; prompts: Row[]; events: Row[] }
export const emptyRows = (): Rows => ({ raw: [], blocks: [], tool_calls: [], tool_starts: [], tool_results: [], prompts: [], events: [] })

type Json = Record<string, any>
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A block's or result's text, whatever it is made of. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(b => (isObject(b) ? str(b.text ?? (b.type === 'text' ? '' : `[${str(b.type)}]`)) : str(b))).join('\n')
  return str(content)
}

/** What the office's <channel> tag says about a message, if the text is one. */
export function channelOf(text: string): Record<string, string> | null {
  const tag = /^\s*<channel ([^>]*)>/.exec(text)?.[1]
  if (!tag) return null
  return Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1]!, m[2]!]))
}

/** The rows of one line, added to `rows`. A line that isn't JSON is still kept, as type "unreadable". */
export function addLine(rows: Rows, source: Source, text: string): void {
  const line = clean(text)
  let d: Json | null = null
  try {
    const parsed = JSON.parse(line)
    if (isObject(parsed)) d = parsed
  } catch {}
  const said = Date.parse(str(d?.timestamp))
  const ts = new Date(Number.isFinite(said) ? said : source.at).toISOString()
  const session = str(d?.sessionId ?? d?.session_id)
  rows.raw.push({ agent: source.agent, harness: source.harness, file: source.file, offset: source.offset, ts, type: d ? str(d.type) : 'unreadable', session, line })
  if (!d || source.harness !== 'claude') return
  try {
    claudeLine(rows, { agent: source.agent, session, ts, subagent: str(d.agentId) }, d)
  } catch (e) {
    // a shape nobody expected costs its own rows, never the line
    rows.events.push({ agent: source.agent, session, ts, source: 'logs', name: 'line_not_understood', id: `${source.file}:${source.offset}`, attrs: { error: String(e).slice(0, 300), type: str(d.type) } })
  }
}

function claudeLine(rows: Rows, base: { agent: string; session: string; ts: string; subagent: string }, d: Json): void {
  const m = isObject(d.message) ? d.message : {}
  if (d.type === 'assistant') {
    const u = isObject(m.usage) ? m.usage : {}
    const blocks: unknown[] = Array.isArray(m.content) ? m.content : []
    blocks.forEach((b, i) => {
      if (!isObject(b)) return
      rows.blocks.push({
        ...base,
        message_id: str(m.id),
        uuid: `${str(d.uuid)}:${i}`,
        request_id: str(d.requestId),
        kind: str(b.type),
        text: b.type === 'text' ? str(b.text) : b.type === 'thinking' ? str(b.thinking) : '',
        model: str(m.model),
        requested_model: str(d.requestedModel),
        effort: str(d.effort),
        speed: str(u.speed),
        service_tier: str(u.service_tier),
        stop_reason: str(m.stop_reason),
        version: str(d.version),
        cwd: str(d.cwd),
        skill: str(d.attributionSkill),
        error: d.isApiErrorMessage ? str(d.error) || 'error' : '',
        input_tokens: num(u.input_tokens),
        output_tokens: num(u.output_tokens),
        thinking_tokens: num(u.output_tokens_details?.thinking_tokens),
        cache_read_tokens: num(u.cache_read_input_tokens),
        cache_write_tokens: num(u.cache_creation_input_tokens),
        cache_write_1h_tokens: num(u.cache_creation?.ephemeral_1h_input_tokens),
        web_searches: num(u.server_tool_use?.web_search_requests),
        web_fetches: num(u.server_tool_use?.web_fetch_requests),
        thinking_ms: num(d.thinkingDurationMs),
        tool_input_ms: num(d.toolInputStreamMs),
      })
      if (b.type !== 'tool_use') return
      const input = isObject(b.input) ? b.input : {}
      const command = b.name === 'Bash' ? str(input.command) : ''
      const programs = programsOf(command)
      rows.tool_calls.push({
        ...base,
        tool_id: str(b.id),
        message_id: str(m.id),
        name: str(b.name),
        mcp_server: /^mcp__(.+?)__/.exec(str(b.name))?.[1] ?? '',
        input: JSON.stringify(input),
        command,
        programs,
        nix_packages: nixPackagesOf(command),
        description: str(input.description),
        background: input.run_in_background === true ? 1 : 0,
      })
    })
    return
  }
  if (d.type === 'call-started') {
    rows.tool_starts.push({ agent: base.agent, tool_id: str(d.toolUseId), ts: base.ts })
    return
  }
  if (d.type === 'user') {
    const content: unknown[] = Array.isArray(m.content) ? m.content : [{ type: 'text', text: str(m.content) }]
    const said: string[] = []
    let images = 0
    for (const b of content) {
      if (!isObject(b)) continue
      if (b.type === 'text') said.push(str(b.text))
      else if (b.type === 'image') images++
      if (b.type !== 'tool_result') continue
      const text = textOf(b.content)
      const r = isObject(d.toolUseResult) ? d.toolUseResult : {}
      const failed = b.is_error === true
      const code = /^(?:Error: )?Exit code (\d+)/.exec(text)?.[1]
      rows.tool_results.push({
        ...base,
        tool_id: str(b.tool_use_id),
        prompt_id: str(d.promptId),
        is_error: failed ? 1 : 0,
        // a shell's result has its stdout; one that didn't fail ended with 0
        exit_code: code !== undefined ? Number(code) : !failed && 'stdout' in r ? 0 : null,
        interrupted: r.interrupted === true ? 1 : 0,
        denied: str(d.toolDenialKind),
        decision: str(d.permissionDecision?.decision),
        decision_by: str(d.permissionDecision?.source),
        chars: text.length,
        error: failed ? text.slice(0, 4000) : '',
        missing: missingIn(text),
      })
    }
    if (!said.length && !images) return
    const text = said.join('\n')
    const channel = channelOf(text) ?? {}
    rows.prompts.push({
      ...base,
      uuid: str(d.uuid),
      prompt_id: str(d.promptId),
      source: str(d.promptSource),
      origin: str(d.turnOrigin ?? d.origin),
      // hidden: written by the harness, not said by anyone
      hidden: d.isMeta || d.isCompactSummary ? 1 : 0,
      channel: channel.source ?? '',
      chat_id: channel.chat_id ?? '',
      message_id: channel.message_id ?? '',
      sender: channel.sender ?? channel.from ?? '',
      sender_role: channel.sender_role ?? '',
      images,
      text,
    })
    return
  }
  if (d.type === 'system') {
    const { parentUuid: _, uuid, type: __, subtype, timestamp: ___, sessionId: ____, session_id: _____, userType: ______, ...rest } = d
    rows.events.push({ ...eventBase(base), source: 'transcript', name: str(subtype), id: str(uuid), attrs: attrsOf(rest) })
  }
}

const eventBase = ({ agent, session, ts }: { agent: string; session: string; ts: string }) => ({ agent, session, ts })

/** An event's facts, each as text. */
export function attrsOf(facts: Json): Record<string, string> {
  return Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, clean(str(v))]))
}

/** The rows of an OpenTelemetry logs export (OTLP over HTTP, as JSON): what the harness's telemetry says of itself. */
export function telemetryRows(agent: string, body: unknown): Row[] {
  const value = (v: Json | undefined): string => {
    if (!v) return ''
    if ('arrayValue' in v || 'kvlistValue' in v) return JSON.stringify(v)
    return str(v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue)
  }
  const attrs = (list: unknown): Record<string, string> => Object.fromEntries((Array.isArray(list) ? list : []).filter(isObject).map(a => [str(a.key), clean(value(a.value))]))
  const out: Row[] = []
  for (const resource of (isObject(body) && Array.isArray(body.resourceLogs) ? body.resourceLogs : []) as Json[])
    for (const scope of (resource.scopeLogs ?? []) as Json[])
      for (const record of (scope.logRecords ?? []) as Json[]) {
        const facts = attrs(record.attributes)
        // who is signed in is the same on every event, and nobody's business here
        for (const key of Object.keys(facts)) if (/^(user\.|organization\.|terminal\.)/.test(key)) delete facts[key]
        const ms = Number(BigInt(str(record.timeUnixNano || record.observedTimeUnixNano) || '0') / 1_000_000n)
        const session = facts['session.id'] ?? facts['conversation.id'] ?? ''
        const name = str(record.eventName) || value(record.body) || facts['event.name'] || ''
        out.push({ agent, session, ts: new Date(ms || Date.now()).toISOString(), source: 'telemetry', name, id: `${session}:${facts['event.sequence'] ?? ''}:${Bun.hash(JSON.stringify(record)).toString(36)}`, attrs: facts })
      }
  return out
}
