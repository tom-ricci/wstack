/**
 * A line in words, as the CLI prints it and the connector hands it to an app. Like protocol.ts, the
 * CLI bundles this for Node, so nothing here may use Bun.
 */

import type { Line, LineMessage } from './protocol.ts'

/** What a caller looks for on a line: the agent wrote, or settled a message without writing. */
export const news = (m: LineMessage) => m.from === 'agent' || m.outcome === 'done' || m.outcome === 'no_reply_needed'

export const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

export function said(m: LineMessage): string {
  if (m.from === 'caller') return m.outcome === 'done' || m.outcome === 'no_reply_needed' ? `[${stamp(m.at)}] you (marked ${m.outcome === 'done' ? 'done' : 'no reply needed'}):\n${m.text}` : `[${stamp(m.at)}] you:\n${m.text}`
  return `[${stamp(m.at)}] ${m.author}${m.edited ? ' (edited)' : ''}:\n${m.text}`
}

export const STATUS: Record<Line['status'], string> = {
  waiting: 'waiting: the agent has not taken it up yet',
  seen: 'seen: the agent is on it',
  answered: 'answered',
  done: 'marked done, with nothing to say',
  no_reply_needed: 'marked as needing no reply',
}

export function showLine(line: Line, all = false): string {
  const head = `${line.id}: a line with ${line.agentName}, ${STATUS[line.status]}${all ? `, opened ${stamp(line.created)}` : ''}`
  const shown = all ? line.messages : line.messages.filter(news)
  return [head, ...shown.map(said)].join('\n\n')
}
