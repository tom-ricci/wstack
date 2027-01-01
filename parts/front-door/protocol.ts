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
export const NAME = /^[\w .·@()+-]{1,60}$/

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

/** Whose a key is: a caller's (its lines), or a computer's (its wstack daemon). */
export type KeyKind = 'caller' | 'computer'

export type KeyInfo = { name: string; kind: KeyKind; created: string; source: 'api' | 'file' }

// Computers: a person's own machine, where the office's agents may work through its wstack daemon
// (parts/daemon). The daemon comes in here with a key of its own kind, asks for jobs, and answers
// them. It calls out, so the computer opens no port.

/** A computer's key: "wck_" and 40 letters or digits. It can do nothing a caller's key can, nor the other way round. */
export const COMPUTER_KEY = /^wck_[A-Za-z0-9]{40}$/

/** A job's id. */
export const JOB_ID = /^job-[0-9a-f]{12}$/

/** The most of a command's output that is kept. */
export const MAX_OUTPUT = 1_000_000

/** What a daemon says of its computer when it starts: the projects by name, never where they are. */
export type ComputerInfo = { version: string; projects: string[]; paused?: boolean }

/** What an admin said to the agent lately, from the post office's own record: never the agent's word. */
export type AdminWords = { by: string; text: string; at: number }

/**
 * What an agent asks of a computer:
 * - run: a command
 * - chat: a message into a Claude Code conversation there, a new one or one it names; the output is
 *   what that Claude says, and the job ends with its turn
 * - chats: which conversations a project has
 * - read: the last messages of one
 */
export type JobKind = 'run' | 'chat' | 'chats' | 'read'

/** A conversation's id, Claude Code's own. */
export const CHAT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** Something an agent wants done on a computer. */
export type Job = {
  id: string
  kind: JobKind
  /** Who asks, as the post office knows it (the agent's link token). */
  agent: { id: string; name: string }
  /** The project, and maybe a folder in it: site, or site/docs. */
  project: string
  /** The command, or the message for a chat. */
  command: string
  /** The conversation (chat, read). */
  chat?: string
  /** Why, in the agent's own words: a claim. */
  reason?: string
  admin: AdminWords[]
  /** An admin was shown exactly this command on a card, after the check wasn't sure of it, and allowed it. */
  approved?: { by: string; at: number }
  /** Seconds the command may take. */
  timeout: number
}

/**
 * - queued: the computer hasn't taken it yet
 * - checking: its daemon has it, and is deciding whether to run it
 * - asking: its check isn't sure, and an admin is asked on a card; allowed, it is queued again
 * - running / done (with its exit code)
 * - refused: the daemon won't run it, and says why
 * - failed: it couldn't be run, or what became of it isn't known
 * - stopped: the agent stopped it, or its time was up
 */
export type JobStatus = 'queued' | 'checking' | 'asking' | 'running' | 'done' | 'refused' | 'failed' | 'stopped'
export const ENDED: readonly JobStatus[] = ['done', 'refused', 'failed', 'stopped']

/**
 * What a daemon says about a job as it goes. `output` is what came since it last said, and `at` how
 * much came before that, so an update sent twice (its answer got lost) isn't kept twice.
 */
export type JobUpdate = { status: JobStatus; output?: string; at?: number; exit?: number; why?: string; chat?: string; /** refused, but only for want of being sure: an admin may allow it */ unsure?: boolean }

/** What a daemon is told when it asks for work: new jobs, and running ones to stop. */
export type Work = { jobs: Job[]; stop: string[] }

/** A job as the agent that asked sees it: the output after the offset it asked with. */
export type JobView = {
  id: string; computer: string; kind: JobKind; project: string; command: string; status: JobStatus
  output: string; offset: number; exit?: number; why?: string
  /** The conversation it is in, once known. */
  chat?: string
  /** The computer is out of reach just now, and may be back. */
  away?: boolean
}

export type ComputerView = { name: string; online: boolean; seen: number; projects: string[]; paused: boolean }
