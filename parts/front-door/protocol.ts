/**
 * What the front door and every client agree on: the shapes on the wire, the id and key formats,
 * and the limits. The CLI imports this file only (it is bundled for Node), so nothing here may use
 * Bun. The lines themselves are the post office's (post-office/lines.ts): these shapes are theirs.
 */

/** The API's version, in every path: a change that breaks old clients gets a new one. */
export const API = 'v1'

/** A line's id: "line-" and 8 lowercase letters or digits, short enough to type. */
export const LINE_ID = /^line-[a-z0-9]{8}$/

/** A key: "sbk_" and 40 letters or digits. Only its SHA-256 is ever stored. */
export const KEY = /^sbk_[A-Za-z0-9]{40}$/

/** A key's name: the caller's name, as the office's agents see it ("a line with <name>"). */
export const NAME = /^[\w .·@()-]{1,60}$/

export const MAX_TEXT = 16_000

/** The longest a wait holds a request open. */
export const MAX_WAIT_SECONDS = 50

export type LineMessage = {
  seq: number
  id: string
  /** The caller (you), or the agent the line is with. */
  from: 'caller' | 'agent'
  author: string
  text: string
  /** Milliseconds since the epoch. */
  at: number
  edited?: number
  /** On a caller's message: what the agent did with it, without writing. */
  outcome?: 'seen' | 'done' | 'no_reply_needed' | 'parked'
}

/**
 * - waiting: you spoke last, and the agent has done nothing with it yet
 * - seen: the agent has it, and is on it
 * - answered: the agent wrote after your latest message
 * - done / no_reply_needed: the agent settled your latest message without writing
 */
export type Status = 'waiting' | 'seen' | 'answered' | 'done' | 'no_reply_needed'

export type Line = {
  id: string
  caller: string
  /** The agent's id, and the name it goes by. */
  agent: string
  agentName: string
  created: number
  status: Status
  /** What changed after the cursor asked with (all of it without one). */
  messages: LineMessage[]
  /** The cursor to ask with next. */
  cursor: number
}

export type Inbox = { lines: Line[]; cursor: number }

export type Me = { name: string }

export type KeyInfo = { name: string; created: string; source: 'api' | 'file' }
