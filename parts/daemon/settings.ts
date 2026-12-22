/**
 * The daemon's files on this computer.
 *
 * - ~/.config/wstack/daemon.json: the owner's settings. The daemon reads them as it starts and never
 *   writes them, so they can come from a dotfiles repository
 * - ~/.config/wstack/daemon-key.json: the door and this computer's key, from `wstack daemon authenticate`
 * - ~/.local/state/wstack/daemon: whether it is paused, and the log of every request
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { JobKind } from '@wstack/front-door/protocol.ts'
import type { ChatsSetting } from './chats.ts'
import type { CheckSettings } from './check.ts'

export type Settings = {
  /** The projects agents may work in: a name for each, and its folder. */
  projects?: Record<string, string>
  /** The agents that may use this computer, by id. Nobody, if not said; "*" is every agent. */
  agents?: string[]
  check?: CheckSettings
  /** Claude Code conversations: "own" lets agents start them and go on with those, "all" with the owner's too. Off if not said. */
  chats?: ChatsSetting
  /** The door and this computer's key, when they don't come from `authenticate`: the key in a file of its own. */
  url?: string
  keyFile?: string
}

export type Key = { url: string; key: string }

const config = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'wstack')
export const settingsPath = () => process.env.WSTACK_DAEMON_CONFIG || join(config(), 'daemon.json')
export const keyPath = () => join(config(), 'daemon-key.json')
export const stateDir = () => process.env.WSTACK_DAEMON_STATE || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'wstack', 'daemon')

export const home = (path: string) => (path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path)

/** What is wrong with a daemon.json, in words. */
export function problems(s: Settings): string[] {
  const found: string[] = []
  const list = (value: unknown) => value === undefined || (Array.isArray(value) && value.every(v => typeof v === 'string'))
  if (typeof s !== 'object' || s === null || Array.isArray(s)) return ['it is not a JSON object']
  const known = ['projects', 'agents', 'check', 'chats', 'url', 'keyFile', '$schema']
  // a misspelt setting would otherwise be a rule that silently isn't there
  for (const key of Object.keys(s)) if (!known.includes(key)) found.push(`no setting ${JSON.stringify(key)}`)
  for (const [name, path] of Object.entries(s.projects ?? {})) {
    if (!/^[\w.-]{1,60}$/.test(name)) found.push(`a project's name is letters, digits and . _ -: ${JSON.stringify(name)}`)
    if (typeof path !== 'string' || !/^(~|\/)/.test(path)) found.push(`${name}: a full path is needed, or one from ~/`)
  }
  if (!list(s.agents)) found.push('agents: a list of agents\' ids is needed')
  if (s.chats !== undefined && !['off', 'own', 'all'].includes(s.chats)) found.push('chats: off, own or all')
  const check = s.check ?? {}
  for (const key of Object.keys(check)) if (!['allow', 'deny', 'rules', 'unsure', 'model', 'timeout'].includes(key)) found.push(`no setting ${JSON.stringify(`check.${key}`)}`)
  if (!list(check.allow)) found.push('check.allow: a list of commands is needed')
  if (!list(check.deny)) found.push('check.deny: a list of commands is needed')
  if (check.rules !== undefined && typeof check.rules !== 'string') found.push('check.rules: text is needed')
  if (check.unsure !== undefined && !['ask', 'refuse'].includes(check.unsure)) found.push('check.unsure: ask or refuse')
  return found
}

export function readSettings(): Settings {
  const path = settingsPath()
  let s: Settings
  try {
    s = JSON.parse(readFileSync(path, 'utf8')) as Settings
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`${path}: ${(e as Error).message}`)
  }
  const wrong = problems(s)
  if (wrong.length) throw new Error(`${path}: ${wrong.join('; ')}`)
  return s
}

export function readKey(s: Settings): Key | null {
  let saved: Partial<Key> = {}
  try {
    saved = JSON.parse(readFileSync(keyPath(), 'utf8')) as Partial<Key>
  } catch {}
  const file = process.env.WSTACK_DAEMON_KEY_FILE || s.keyFile
  const key = file ? readFileSync(home(file), 'utf8').trim() : saved.key
  const url = (process.env.WSTACK_DOOR_URL || s.url || saved.url || '').replace(/\/+$/, '')
  return key && url ? { url, key } : null
}

export function saveKey(key: Key): void {
  mkdirSync(config(), { recursive: true })
  writeFileSync(keyPath(), JSON.stringify(key, null, 2) + '\n', { mode: 0o600 })
  chmodSync(keyPath(), 0o600)
}

// paused: a file, so that it lasts, and so that pausing needs nothing from the daemon

const pausePath = () => join(stateDir(), 'paused')
export const isPaused = () => existsSync(pausePath())
export function setPaused(paused: boolean): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  if (paused) writeFileSync(pausePath(), new Date().toISOString() + '\n')
  else rmSync(pausePath(), { force: true })
}

export type Entry = { at: string; job: string; kind?: JobKind; agent: string; project: string; command: string; chat?: string; reason?: string; event: 'asked' | 'refused' | 'runs' | 'ended'; why?: string; by?: string; exit?: number; output?: number }

const logPath = () => join(stateDir(), 'log.jsonl')
const LOG_BYTES = 10 * 1024 * 1024

/** Kept on this computer whatever the office keeps; the log before is kept once, as log.1.jsonl. */
export function record(entry: Entry): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  try {
    if (statSync(logPath()).size > LOG_BYTES) renameSync(logPath(), join(stateDir(), 'log.1.jsonl'))
  } catch {}
  appendFileSync(logPath(), JSON.stringify(entry) + '\n', { mode: 0o600 })
}

export function readLog(lines: number): Entry[] {
  try {
    return readFileSync(logPath(), 'utf8').trimEnd().split('\n').slice(-lines).filter(Boolean).map(l => JSON.parse(l) as Entry)
  } catch {
    return []
  }
}
