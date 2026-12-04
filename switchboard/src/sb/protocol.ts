/**
 * What the server and every client agree on: the shapes on the wire, the id and key formats, and
 * the limits. The CLI imports this file only (it is bundled for Node), so nothing here may use Bun.
 */

/** The API's version, in every path: a change that breaks old clients gets a new one. */
export const API = 'v1'

/** An ask's id: "sb-" and 8 lowercase letters or digits, short enough to type. */
export const ASK_ID = /^sb-[a-z0-9]{8}$/

/** A key: "sbk_" and 40 letters or digits. Only its SHA-256 is ever stored. */
export const KEY = /^sbk_[A-Za-z0-9]{40}$/

/** A key's name, shown as the asker's name in Discord: what a person would call that agent. */
export const NAME = /^[\w .·@()-]{1,60}$/

export const MAX_TEXT = 16_000

/** The longest a wait holds a request open. Cloudflare drops a response after 100 s. */
export const MAX_WAIT_SECONDS = 50

/**
 * - client: an agent outside the team. It asks, follows up and waits, on its own asks only.
 * - agent: one of the team. It reads any ask and answers it.
 * - admin: everything, and keys.
 */
export type Role = 'client' | 'agent' | 'admin'
export const ROLES: readonly Role[] = ['client', 'agent', 'admin']

export type Message = {
  seq: number
  kind: 'question' | 'answer'
  author: string
  text: string
  /** answers only: 1 for the first answer to the ask, then 2, 3... */
  revision?: number
  at: string
}

/**
 * - waiting: the asker spoke last; no answer to its latest question yet
 * - answered: an answer came after the asker's latest question
 */
export type Status = 'waiting' | 'answered'

export type Ask = {
  id: string
  from: string
  /** the team member it was addressed to, if any */
  to?: string
  status: Status
  created: string
  /** the Discord post it lives in, when the server posts to Discord */
  link?: string
  messages: Message[]
}

export type WaitResult =
  | { status: 'answered'; id: string; answer: Message }
  | { status: 'waiting'; id: string; since: string; note: string }

export type Me = { name: string; role: Role }

export type KeyInfo = { name: string; role: Role; created: string; source: 'api' | 'file' }

export type ApiError = { error: string }
