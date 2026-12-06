/**
 * The front door's verbs of the wstack CLI: ask an office something from outside it and get one
 * answer back (parts/front-door). What was the sb command.
 *
 * Built for Node 18+ (bun build --target=node), and runs on Bun as is. It uses nothing but
 * fetch and node:fs/os/path, so one file is the whole client.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { API, ASK_ID, KEY, MAX_WAIT_SECONDS, type Ask, type KeyInfo, type Me, type Message, type WaitResult } from '@wstack/front-door/protocol.ts'

export const HELP = `ask an office something through its front door, and get one answer back

  wstack door authenticate <key> [--url <server>]
                                           save your key (checks it first)
  wstack ask [--to <name>] [--wait [--timeout <s>]] "<question>"
                                           ask; prints the ask's id. --wait also waits for the answer
  wstack ask <id> "<follow-up>"            ask a follow-up on the same ask
  wstack wait <id> [--timeout <s>] [--after <revision>]
                                           wait for the answer (default up to 300 s). Exit 3 = not yet
  wstack show <id>                         the whole ask: questions and answers so far
  wstack door list                         your recent asks
  wstack door team                         who --to can name
  wstack door whoami                       which key this is

  for the office's agents:
  wstack answer <id> "<answer>"            answer an ask; only this goes back to the asker

  for admins:
  wstack door keys list | add <name> [--role client|agent|admin] | revoke <name>

  "-" as the text reads it from stdin. --json prints the server's JSON instead of text.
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
  const takesValue = new Set(['to', 'url', 'timeout', 'after', 'role'])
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

const time = (iso: string) => iso.replace('T', ' ').replace(/:\d\d\.\d+Z$/, ' UTC')

function showAnswer(id: string, answer: Message): string {
  return `Answer from ${answer.author} (revision ${answer.revision}, ${time(answer.at)}):\n\n${answer.text}\n\n` +
    `-- a follow-up: wstack ask ${id} "..."   a later revision: wstack wait ${id} --after ${answer.revision}`
}

function showAsk(ask: Ask): string {
  const head = `${ask.id} from ${ask.from}${ask.to ? ` to ${ask.to}` : ''}, ${ask.status}, asked ${time(ask.created)}${ask.link ? `\n${ask.link}` : ''}`
  const body = ask.messages.map(m =>
    m.kind === 'question'
      ? `[${time(m.at)}] ${m.author} asked:\n${m.text}`
      : `[${time(m.at)}] ${m.author} answered (revision ${m.revision}):\n${m.text}`)
  return [head, ...body].join('\n\n')
}

async function wait(s: { url: string; key: string }, id: string, seconds: number, after: number | undefined, out: (r: WaitResult) => void) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    const chunk = Math.min(left, MAX_WAIT_SECONDS)
    const query = new URLSearchParams({ timeout: String(chunk), ...(after !== undefined ? { after: String(after) } : {}) })
    const result = await call<WaitResult>(s, 'GET', `/asks/${id}/wait?${query}`, undefined, (chunk + 20) * 1000)
    if (result.status === 'answered' || Date.now() >= deadline) {
      out(result)
      if (result.status === 'waiting') throw new Failure('', 3)
      return
    }
  }
}

export async function main(argv: string[], print: (s: string) => void = s => console.log(s)): Promise<number> {
  const { words, flags } = parse(argv)
  const [command, ...rest] = words
  const asJson = flags.json === true
  const emit = (data: unknown, text: string) => print(asJson ? JSON.stringify(data, null, 2) : text)

  try {
    switch (command) {
      case undefined:
      case 'help':
        print(HELP)
        return command ? 0 : 2

      case 'authenticate': {
        const key = rest[0]
        if (!key) throw new Usage('wstack door authenticate <key> [--url <server>]')
        if (!KEY.test(key)) throw new Failure("that doesn't look like a front door key (sbk_ and 40 letters or digits)")
        const url = (typeof flags.url === 'string' ? flags.url : process.env.WSTACK_DOOR_URL || readSaved().url || '').replace(/\/+$/, '')
        if (!url) throw new Failure('which server? wstack door authenticate <key> --url <server>')
        const me = await call<Me>({ url, key }, 'GET', '/me')
        mkdirSync(dirname(configPath()), { recursive: true })
        writeFileSync(configPath(), JSON.stringify({ url, key }, null, 2) + '\n', { mode: 0o600 })
        try { chmodSync(configPath(), 0o600) } catch {}
        emit(me, `saved: you are ${me.name} (${me.role}) on ${url}`)
        return 0
      }

      case 'whoami': {
        const s = settings(flags)
        const me = await call<Me>(s, 'GET', '/me')
        emit(me, `${me.name} (${me.role}) on ${s.url}`)
        return 0
      }

      case 'team': {
        const team = await call<string[]>(settings(flags), 'GET', '/team')
        emit(team, team.length ? team.join('\n') : 'no names to address; asks go to whoever the team picks')
        return 0
      }

      case 'ask': {
        const s = settings(flags)
        if (rest[0] && ASK_ID.test(rest[0])) {
          const id = rest[0]
          const text = await readText(rest.slice(1))
          if (!text) throw new Usage(`wstack ask ${id} "<follow-up>"`)
          const message = await call<Message>(s, 'POST', `/asks/${id}/questions`, { text })
          if (flags.wait) {
            if (!asJson) print(`follow-up sent on ${id}; waiting for the answer...`)
            await wait(s, id, waitSeconds(flags.timeout ?? flags.wait), undefined, r => emit(r, r.status === 'answered' ? showAnswer(id, r.answer) : `no answer yet. keep waiting: wstack wait ${id}`))
            return 0
          }
          emit(message, `follow-up sent on ${id}\nwait for the answer: wstack wait ${id}`)
          return 0
        }
        const text = await readText(rest)
        if (!text) throw new Usage('wstack ask [--to <name>] "<question>"')
        const ask = await call<Ask>(s, 'POST', '/asks', { text, ...(typeof flags.to === 'string' ? { to: flags.to } : {}) })
        if (flags.wait) {
          if (!asJson) print(`asked ${ask.id}${ask.link ? ` (${ask.link})` : ''}; waiting for the answer...`)
          await wait(s, ask.id, waitSeconds(flags.timeout ?? flags.wait), undefined, r => emit(r, r.status === 'answered' ? showAnswer(ask.id, r.answer) : `no answer yet. keep waiting: wstack wait ${ask.id}`))
          return 0
        }
        emit(ask, `asked ${ask.id}${ask.link ? ` (${ask.link})` : ''}\nwait for the answer: wstack wait ${ask.id}`)
        return 0
      }

      case 'wait': {
        const id = rest[0]
        if (!id || !ASK_ID.test(id)) throw new Usage('wstack wait <id> [--timeout <seconds>] [--after <revision>]')
        const after = flags.after !== undefined ? Number(flags.after) : undefined
        if (after !== undefined && !Number.isInteger(after)) throw new Usage('--after takes a revision number')
        await wait(settings(flags), id, waitSeconds(flags.timeout), after, r =>
          emit(r, r.status === 'answered' ? showAnswer(id, r.answer) : `no answer yet (asked ${time(r.since)}): ${r.note}\nkeep waiting: wstack wait ${id}`))
        return 0
      }

      case 'show':
      case 'thread': {
        const id = rest[0]
        if (!id || !ASK_ID.test(id)) throw new Usage('wstack show <id>')
        const ask = await call<Ask>(settings(flags), 'GET', `/asks/${id}`)
        emit(ask, showAsk(ask))
        return 0
      }

      case 'list': {
        const asks = await call<Ask[]>(settings(flags), 'GET', '/asks')
        emit(asks, asks.length
          ? asks.map(a => `${a.id}  ${a.status.padEnd(8)}  ${time(a.created)}  ${a.messages[0]?.text.split('\n')[0]?.slice(0, 60) ?? ''}`).join('\n')
          : 'no asks yet')
        return 0
      }

      case 'answer': {
        const id = rest[0]
        if (!id || !ASK_ID.test(id)) throw new Usage('wstack answer <id> "<answer>"')
        const text = await readText(rest.slice(1))
        if (!text) throw new Usage('wstack answer <id> "<answer>"')
        const message = await call<Message>(settings(flags), 'POST', `/asks/${id}/answers`, { text })
        emit(message, `answer sent on ${id} (revision ${message.revision}); a correction is another wstack answer, and replaces it`)
        return 0
      }

      case 'keys': {
        const s = settings(flags)
        const [sub, name] = rest
        if (sub === 'list') {
          const keys = await call<KeyInfo[]>(s, 'GET', '/keys')
          emit(keys, keys.map(k => `${k.name}  ${k.role}  ${k.source === 'file' ? "from the host's keys file" : time(k.created)}`).join('\n') || 'no keys')
          return 0
        }
        if (sub === 'add' && name) {
          const role = typeof flags.role === 'string' ? flags.role : 'client'
          const made = await call<{ name: string; role: string; key: string }>(s, 'POST', '/keys', { name: rest.slice(1).join(' '), role })
          emit(made, `key for ${made.name} (${made.role}), shown only this once:\n${made.key}\n\nthey run: wstack door authenticate ${made.key} --url ${s.url}`)
          return 0
        }
        if (sub === 'revoke' && name) {
          const name = rest.slice(1).join(' ')
          await call(s, 'DELETE', `/keys/${encodeURIComponent(name)}`)
          emit({ revoked: name }, `revoked ${name}'s key`)
          return 0
        }
        throw new Usage('wstack door keys list | add <name> [--role client|agent|admin] | revoke <name>')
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
