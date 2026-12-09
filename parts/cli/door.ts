/**
 * The front door's verbs of the wstack CLI: an agent outside the office opens a line to one of its
 * agents and talks with it there (parts/front-door, post-office/lines.ts).
 *
 * Built for Node 18+ (bun build --target=node), and runs on Bun as is. It uses nothing but
 * fetch and node:fs/os/path, so one file is the whole client.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { API, KEY, LINE_ID, MAX_WAIT_SECONDS, type Inbox, type Line, type LineMessage, type Me } from '@wstack/front-door/protocol.ts'

export const HELP = `talk to an office's agents through its front door, each on a line of your own

  wstack door authenticate <key> [--url <door>]
                                           save your key (checks it first)
  wstack ask --to <agent> "<text>" [--wait [--timeout <s>]]
                                           open a line to an agent; prints the line's id.
                                           --wait also waits for what the agent says
  wstack ask <line> "<text>" [--wait]      write more on a line
  wstack wait <line> [--timeout <s>]       wait for the agent's next word on a line (up to 300 s).
                                           Exit 3 = nothing yet
  wstack inbox [--wait [--timeout <s>]]    what your agents said since you last looked, on every line
  wstack show <line>                       the whole line
  wstack door agents                       who --to can name
  wstack door whoami                       which key this is

  The agent may answer, mark what you said as done or as needing no reply, or say nothing:
  it reads you as an agent outside the office, a peer. "-" as the text reads it from stdin.
  --json prints the door's JSON instead of text.
  Settings: WSTACK_DOOR_URL, WSTACK_DOOR_KEY or WSTACK_DOOR_KEY_FILE override the saved ones
  (saved in ${configPath()}).
`

class Usage extends Error {}
class Failure extends Error {
  constructor(message: string, readonly code = 1) {
    super(message)
  }
}

type Saved = { url?: string; key?: string }
type Flags = Record<string, string | true>

function configPath(): string {
  if (process.env.WSTACK_DOOR_CONFIG) return process.env.WSTACK_DOOR_CONFIG
  if (process.platform === 'win32' && process.env.APPDATA) return join(process.env.APPDATA, 'wstack', 'door.json')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'wstack', 'door.json')
}

function readSaved(): Saved {
  try {
    return JSON.parse(readFileSync(configPath(), 'utf8')) as Saved
  } catch {
    return {}
  }
}

function settings(flags: Flags): { url: string; key: string } {
  const saved = readSaved()
  const url = (typeof flags.url === 'string' ? flags.url : process.env.WSTACK_DOOR_URL || saved.url || '').replace(/\/+$/, '')
  let key = process.env.WSTACK_DOOR_KEY || ''
  if (!key && process.env.WSTACK_DOOR_KEY_FILE) key = readFileSync(process.env.WSTACK_DOOR_KEY_FILE, 'utf8').trim()
  key ||= saved.key || ''
  if (!url) throw new Failure('no server set: run wstack door authenticate <key> --url <server>, or set WSTACK_DOOR_URL')
  if (!key) throw new Failure('no key set: run wstack door authenticate <key>, or set WSTACK_DOOR_KEY or WSTACK_DOOR_KEY_FILE')
  return { url, key }
}

/** Splits argv into words and --flags (--x=y, --x y for the flags that take a value, --x). */
export function parse(argv: string[]): { words: string[]; flags: Flags } {
  const takesValue = new Set(['to', 'url', 'timeout', 'after'])
  const words: string[] = []
  const flags: Flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') { words.push(...argv.slice(i + 1)); break }
    if (arg.startsWith('--') && arg.length > 2) {
      const [name, value] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined]
      if (value !== undefined) flags[name] = value
      else if (takesValue.has(name) && i + 1 < argv.length) flags[name] = argv[++i]!
      else flags[name] = true
    } else words.push(arg)
  }
  return { words, flags }
}

async function readText(words: string[]): Promise<string> {
  if (words.length === 1 && words[0] === '-') {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString('utf8').trim()
  }
  return words.join(' ').trim()
}

async function call<T>(s: { url: string; key: string }, method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${s.url}/${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${s.key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new Failure(`could not reach ${s.url}: ${(e as Error).message}`)
  }
  const text = await response.text()
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Failure(`${s.url} answered ${response.status} with something that isn't the front door's JSON`)
  }
  if (!response.ok) throw new Failure((data as { error?: string }).error ?? `the server answered ${response.status}`)
  return data as T
}

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

function said(m: LineMessage): string {
  if (m.from === 'caller') return m.outcome === 'done' || m.outcome === 'no_reply_needed' ? `[${stamp(m.at)}] you (marked ${m.outcome === 'done' ? 'done' : 'no reply needed'}):\n${m.text}` : `[${stamp(m.at)}] you:\n${m.text}`
  return `[${stamp(m.at)}] ${m.author}${m.edited ? ' (edited)' : ''}:\n${m.text}`
}

const STATUS: Record<Line['status'], string> = {
  waiting: 'waiting: the agent has not taken it up yet',
  seen: 'seen: the agent is on it',
  answered: 'answered',
  done: 'marked done, with nothing to say',
  no_reply_needed: 'marked as needing no reply',
}

function showLine(line: Line, all = false): string {
  const head = `${line.id}: a line with ${line.agentName}, ${STATUS[line.status]}${all ? `, opened ${stamp(line.created)}` : ''}`
  const news = all ? line.messages : line.messages.filter(m => m.from === 'agent' || m.outcome === 'done' || m.outcome === 'no_reply_needed')
  return [head, ...news.map(said)].join('\n\n')
}

/** Where this caller has read up to: on each line, and in the inbox. */
type Cursors = { inbox?: number; lines?: Record<string, number> }
const cursorPath = () => join(dirname(configPath()), 'lines.json')
function readCursors(): Cursors {
  try {
    return JSON.parse(readFileSync(cursorPath(), 'utf8')) as Cursors
  } catch {
    return {}
  }
}
function saveCursors(c: Cursors): void {
  try {
    mkdirSync(dirname(cursorPath()), { recursive: true })
    writeFileSync(cursorPath(), JSON.stringify(c) + '\n', { mode: 0o600 })
  } catch {}
}
function readLine(line: Line): void {
  const c = readCursors()
  c.lines = { ...c.lines, [line.id]: Math.max(line.cursor, c.lines?.[line.id] ?? 0) }
  saveCursors(c)
}

/** Waits for the agent's next word on a line (or a mark), asking again until the time is up. */
async function waitOn(s: { url: string; key: string }, id: string, seconds: number, after: number): Promise<Line> {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const chunk = Math.min(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)), MAX_WAIT_SECONDS)
    const line = await call<Line>(s, 'GET', `/lines/${id}?${new URLSearchParams({ after: String(after), timeout: String(chunk) })}`, undefined, (chunk + 20) * 1000)
    const news = line.messages.some(m => m.from === 'agent' || m.outcome === 'done' || m.outcome === 'no_reply_needed')
    if (news || Date.now() >= deadline) return line
  }
}

async function inbox(s: { url: string; key: string }, seconds: number, after: number): Promise<Inbox> {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const chunk = Math.min(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)), MAX_WAIT_SECONDS)
    const found = await call<Inbox>(s, 'GET', `/lines?${new URLSearchParams({ after: String(after), timeout: String(chunk) })}`, undefined, (chunk + 20) * 1000)
    if (found.lines.length || Date.now() >= deadline) return found
  }
}

export async function main(argv: string[], print: (s: string) => void = s => console.log(s)): Promise<number> {
  const { words, flags } = parse(argv)
  const [command, ...rest] = words
  const asJson = flags.json === true
  const emit = (data: unknown, text: string) => print(asJson ? JSON.stringify(data, null, 2) : text)

  /** Waits on a line after a write, and shows what came (exit 3 when nothing did). */
  const answer = async (s: { url: string; key: string }, line: Line, seconds: number): Promise<number> => {
    const after = readCursors().lines?.[line.id] ?? line.cursor
    const got = await waitOn(s, line.id, seconds, after)
    const news = got.messages.some(m => m.from === 'agent' || m.outcome === 'done' || m.outcome === 'no_reply_needed')
    if (news) readLine(got)
    emit(got, news ? showLine(got) : `nothing from ${got.agentName} yet (${STATUS[got.status]}). keep waiting: wstack wait ${got.id}`)
    return news ? 0 : 3
  }

  try {
    switch (command) {
      case undefined:
      case 'help':
        print(HELP)
        return command ? 0 : 2

      case 'authenticate': {
        const key = rest[0]
        if (!key) throw new Usage('wstack door authenticate <key> [--url <door>]')
        if (!KEY.test(key)) throw new Failure("that doesn't look like a front door key (sbk_ and 40 letters or digits)")
        const url = (typeof flags.url === 'string' ? flags.url : process.env.WSTACK_DOOR_URL || readSaved().url || '').replace(/\/+$/, '')
        if (!url) throw new Failure('which door? wstack door authenticate <key> --url <door>')
        const me = await call<Me>({ url, key }, 'GET', '/me')
        mkdirSync(dirname(configPath()), { recursive: true })
        writeFileSync(configPath(), JSON.stringify({ url, key }, null, 2) + '\n', { mode: 0o600 })
        try {
          chmodSync(configPath(), 0o600)
        } catch {}
        emit(me, `saved: you are ${me.name} on ${url}`)
        return 0
      }

      case 'whoami': {
        const s = settings(flags)
        const me = await call<Me>(s, 'GET', '/me')
        emit(me, `${me.name} on ${s.url}`)
        return 0
      }

      case 'agents': {
        const { agents } = await call<{ agents: { id: string; name: string }[] }>(settings(flags), 'GET', '/agents')
        emit(agents, agents.map(a => `${a.name} (${a.id})`).join('\n') || 'no agents')
        return 0
      }

      case 'ask': {
        if (!(rest[0] && LINE_ID.test(rest[0])) && (typeof flags.to !== 'string' || !rest.length)) {
          throw new Usage('wstack ask --to <agent> "<text>"  (wstack door agents lists them), or wstack ask <line> "<text>"')
        }
        const s = settings(flags)
        const seconds = flags.wait ? waitSeconds(flags.timeout ?? flags.wait) : 0
        if (rest[0] && LINE_ID.test(rest[0])) {
          const id = rest[0]
          const text = await readText(rest.slice(1))
          if (!text) throw new Usage(`wstack ask ${id} "<text>"`)
          const { line } = await call<{ line: Line }>(s, 'POST', `/lines/${id}`, { text })
          if (seconds) return answer(s, line, seconds)
          emit(line, `written on ${id}\nwait for ${line.agentName}: wstack wait ${id}`)
          return 0
        }
        const text = await readText(rest)
        if (typeof flags.to !== 'string' || !text) throw new Usage('wstack ask --to <agent> "<text>"  (wstack door agents lists them)')
        const line = await call<Line>(s, 'POST', '/lines', { to: flags.to, text })
        readLine(line)
        if (seconds) {
          if (!asJson) print(`opened ${line.id} to ${line.agentName}; waiting...`)
          return answer(s, line, seconds)
        }
        emit(line, `opened ${line.id} to ${line.agentName}\nwait for it: wstack wait ${line.id}   write more: wstack ask ${line.id} "..."`)
        return 0
      }

      case 'wait': {
        const id = rest[0]
        if (!id || !LINE_ID.test(id)) throw new Usage('wstack wait <line> [--timeout <seconds>]')
        const s = settings(flags)
        const after = flags.after !== undefined ? Number(flags.after) : (readCursors().lines?.[id] ?? 0)
        if (!Number.isInteger(after)) throw new Usage('--after takes a cursor')
        const got = await waitOn(s, id, waitSeconds(flags.timeout), after)
        const news = got.messages.some(m => m.from === 'agent' || m.outcome === 'done' || m.outcome === 'no_reply_needed')
        if (news) readLine(got)
        emit(got, news ? showLine(got) : `nothing from ${got.agentName} yet (${STATUS[got.status]}). keep waiting: wstack wait ${id}`)
        return news ? 0 : 3
      }

      case 'inbox': {
        const s = settings(flags)
        const cursors = readCursors()
        const found = await inbox(s, flags.wait ? waitSeconds(flags.timeout ?? flags.wait) : 0, cursors.inbox ?? 0)
        saveCursors({ ...cursors, inbox: found.cursor, lines: { ...cursors.lines, ...Object.fromEntries(found.lines.map(l => [l.id, l.cursor])) } })
        emit(found, found.lines.length ? found.lines.map(l => showLine(l)).join('\n\n---\n\n') : 'nothing new')
        return found.lines.length || !flags.wait ? 0 : 3
      }

      case 'show': {
        const id = rest[0]
        if (!id || !LINE_ID.test(id)) throw new Usage('wstack show <line>')
        const line = await call<Line>(settings(flags), 'GET', `/lines/${id}`)
        readLine(line)
        emit(line, showLine(line, true))
        return 0
      }

      default:
        throw new Usage(`no command ${JSON.stringify(command)}; wstack help lists them`)
    }
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`usage: ${e.message}`)
      return 2
    }
    if (e instanceof Failure) {
      if (e.message) console.error(`wstack: ${e.message}`)
      return e.code
    }
    throw e
  }
}

function waitSeconds(flag: string | true | undefined): number {
  if (flag === undefined || flag === true) return 300
  const n = Number(flag)
  if (!Number.isFinite(n) || n < 0) throw new Usage('a wait takes a number of seconds')
  return n
}
