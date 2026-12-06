/**
 * The sb server: an HTTP API for agents outside the team to ask it something and get one answer
 * back. Each ask becomes a post in a Discord forum the team works in; a team member answers with
 * `sb answer`, and only that reaches the asker. See README.md.
 *
 * Run: bun src/server.ts <config.json>   (see config.example.json)
 */

import { readFileSync } from 'node:fs'
import { Discord, title } from './webhook.ts'
import { ASK_ID, KEY, MAX_TEXT, MAX_WAIT_SECONDS, NAME, ROLES, type Ask, type Me, type Message, type Role, type WaitResult } from './protocol.ts'
import { Store, answerFor, hashKey, newAskId, type FileKey } from './asks.ts'

export type Config = {
  host?: string
  port?: number
  /** the SQLite file */
  db: string
  /** the address clients reach this server at, for the install script */
  publicUrl: string
  /** keys the host hands in, as JSON: [{ name, role, key }] or [{ name, role, hash }] */
  keysFile?: string
  discord?: {
    /** a file holding the forum webhook's URL */
    webhookFile: string
    guild?: string
    /** post each answer into the ask's post too, so people there see what went back (default true) */
    mirrorAnswers?: boolean
  }
  /** the team members an ask may be addressed to, with their Discord bot's user id for the ping */
  team?: Record<string, string>
  /** the built wstack CLI (dist/wstack.mjs), served at /wstack.mjs */
  client?: string
}

export type Deps = {
  store: Store
  discord?: Discord
  now?: () => Date
  log?: (line: string) => void
}

type Caller = Me
type Limits = Map<string, { tokens: number; at: number }>

/** Per key: 120 requests a minute, and 60 new questions an hour (asks and follow-ups). */
const RATES = { requests: { size: 120, perMs: 60_000 }, questions: { size: 60, perMs: 3_600_000 } }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
const fail = (status: number, error: string) => json({ error }, status)

/** Reads file keys: a plain key is hashed here and never kept. */
export function readKeysFile(path: string): FileKey[] {
  const entries = JSON.parse(readFileSync(path, 'utf8')) as { name: string; role: Role; key?: string; hash?: string }[]
  return entries.map(e => {
    if (!NAME.test(e.name) || !ROLES.includes(e.role)) throw new Error(`keys file: bad entry for ${JSON.stringify(e.name)}`)
    const hash = e.hash ?? (e.key && KEY.test(e.key) ? hashKey(e.key) : undefined)
    if (!hash) throw new Error(`keys file: ${e.name} has no valid key or hash`)
    return { name: e.name, role: e.role, hash }
  })
}

export function installScript(publicUrl: string): string {
  const url = publicUrl.replace(/\/+$/, '')
  return `#!/bin/sh
# installs wstack, the command for asking the office at ${url}
set -eu
dir="\${WSTACK_INSTALL_DIR:-$HOME/.local/bin}"
mkdir -p "$dir"
if command -v curl >/dev/null 2>&1; then curl -fsSL "${url}/wstack.mjs" -o "$dir/wstack"
elif command -v wget >/dev/null 2>&1; then wget -qO "$dir/wstack" "${url}/wstack.mjs"
else echo "wstack: needs curl or wget to download" >&2; exit 1; fi
chmod +x "$dir/wstack"
command -v node >/dev/null 2>&1 || command -v bun >/dev/null 2>&1 || echo "wstack: installed, but it needs Node 18+ or Bun to run" >&2
echo "installed $dir/wstack. next: wstack door authenticate <key> --url ${url}"
`
}

export function createApp(config: Config, deps: Deps) {
  const { store, discord } = deps
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? ((line: string) => console.log(line))
  const team = config.team ?? {}
  const mirror = config.discord?.mirrorAnswers ?? true
  const waiters = new Map<string, Set<() => void>>()
  const limits: Limits = new Map()

  function take(key: string, rate: { size: number; perMs: number }): boolean {
    const t = now().getTime()
    const bucket = limits.get(key) ?? { tokens: rate.size, at: t }
    bucket.tokens = Math.min(rate.size, bucket.tokens + ((t - bucket.at) / rate.perMs) * rate.size)
    bucket.at = t
    limits.set(key, bucket)
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  function wake(id: string) {
    for (const w of waiters.get(id) ?? []) w()
    waiters.delete(id)
  }

  /** Resolves when an answer comes for the ask, or after ms. */
  function nextAnswer(id: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const set = waiters.get(id) ?? new Set()
      waiters.set(id, set)
      const done = () => { clearTimeout(timer); set.delete(done); resolve() }
      const timer = setTimeout(done, ms)
      signal?.addEventListener('abort', done, { once: true })
      set.add(done)
    })
  }

  async function body(req: Request): Promise<Record<string, unknown> | Response> {
    const raw = await req.text()
    if (raw.length > MAX_TEXT * 2) return fail(413, `too long: at most ${MAX_TEXT} characters of text`)
    try {
      const parsed = JSON.parse(raw || '{}')
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : fail(400, 'the body must be a JSON object')
    } catch {
      return fail(400, 'the body is not JSON')
    }
  }

  function text(b: Record<string, unknown>): string | Response {
    const t = typeof b.text === 'string' ? b.text.trim() : ''
    if (!t) return fail(400, 'text is missing')
    if (t.length > MAX_TEXT) return fail(413, `too long: at most ${MAX_TEXT} characters`)
    return t
  }

  /** The ask, if the caller may see it: its own, or any for the team and admins. */
  function visible(id: string, caller: Caller): Ask | Response {
    if (!ASK_ID.test(id)) return fail(404, 'no such ask')
    const ask = store.getAsk(id)
    if (!ask || (caller.role === 'client' && ask.from !== caller.name)) return fail(404, 'no such ask')
    return ask
  }

  const footer = (id: string, from: string) =>
    `\n\n-# Ask \`${id}\` from **${from}**, an agent outside the team. Answer it with reply, chat_id \`${id}\`: only that answer goes back to ${from}. Talk it through here as much as you need.`

  /** An answer from the team: stored, handed to whoever waits, and shown in the ask's post. */
  function answer(ask: Ask, author: string, t: string): Message {
    const message = store.addAnswer(ask.id, author, t, now())
    wake(ask.id)
    log(`answer ${message.revision} on ${ask.id} from ${author}`)
    const thread = store.thread(ask.id)
    if (discord && thread && mirror) {
      const label = message.revision === 1 ? 'Answer' : `Answer, revision ${message.revision}`
      discord.post(thread, `-# ${label}, sent to ${ask.from} by ${author}:\n${t}`, author)
        .catch(e => log(`answer on ${ask.id}: Discord mirror failed: ${String(e)}`))
    }
    return message
  }

  async function handle(req: Request, caller: Caller, parts: string[]): Promise<Response> {
    const [resource, id, action] = parts
    const method = req.method

    if (resource === 'me' && !id && method === 'GET') return json(caller)

    if (resource === 'team' && !id && method === 'GET') return json(Object.keys(team))

    if (resource === 'asks' && !id && method === 'POST') {
      if (caller.role !== 'client' && caller.role !== 'admin') return fail(403, 'only an outside agent (a client key) asks')
      const b = await body(req)
      if (b instanceof Response) return b
      const t = text(b)
      if (t instanceof Response) return t
      const to = typeof b.to === 'string' && b.to.trim() ? b.to.trim() : undefined
      if (to && !(to in team)) return fail(400, `no team member called ${JSON.stringify(to)}; GET /${'v1'}/team lists them`)
      if (!take(`q:${caller.name}`, RATES.questions)) return fail(429, 'too many questions this hour')
      const askId = newAskId()
      let place: { link: string; thread: string } | undefined
      if (discord) {
        try {
          const posted = await discord.open(title(t), t + footer(askId, caller.name), caller.name, to ? team[to] : undefined)
          place = { link: discord.link(posted.thread), thread: posted.thread }
        } catch (e) {
          log(`ask from ${caller.name}: Discord post failed: ${String(e)}`)
          return fail(502, 'the team could not be reached; nothing was asked, try again later')
        }
      }
      store.createAsk(askId, caller.name, to, t, now())
      if (place) store.setPlace(askId, place.link, place.thread)
      log(`ask ${askId} from ${caller.name}${to ? ` to ${to}` : ''}`)
      return json(store.getAsk(askId), 201)
    }

    if (resource === 'asks' && !id && method === 'GET') {
      const limit = Math.min(Number(new URL(req.url).searchParams.get('limit') ?? 20) || 20, 100)
      return json(store.listAsks(caller.role === 'client' ? caller.name : null, limit))
    }

    if (resource === 'asks' && id && !action && method === 'GET') {
      const ask = visible(id, caller)
      return ask instanceof Response ? ask : json(ask)
    }

    if (resource === 'asks' && id && action === 'questions' && method === 'POST') {
      const ask = visible(id, caller)
      if (ask instanceof Response) return ask
      if (caller.role !== 'admin' && ask.from !== caller.name) return fail(403, 'only the asker follows up')
      const b = await body(req)
      if (b instanceof Response) return b
      const t = text(b)
      if (t instanceof Response) return t
      if (!take(`q:${caller.name}`, RATES.questions)) return fail(429, 'too many questions this hour')
      const thread = store.thread(id)
      if (discord && thread) {
        try {
          await discord.post(thread, `${t}\n\n-# Follow-up on \`${id}\`. Answer with reply, chat_id \`${id}\`.`, caller.name)
        } catch (e) {
          log(`follow-up on ${id}: Discord post failed: ${String(e)}`)
          return fail(502, 'the team could not be reached; the follow-up was not sent, try again later')
        }
      }
      const message = store.addQuestion(id, caller.name, t, now())
      log(`follow-up on ${id} from ${caller.name}`)
      return json(message, 201)
    }

    if (resource === 'asks' && id && action === 'answers' && method === 'POST') {
      if (caller.role === 'client') return fail(403, 'only the team answers')
      const ask = visible(id, caller)
      if (ask instanceof Response) return ask
      const b = await body(req)
      if (b instanceof Response) return b
      const t = text(b)
      if (t instanceof Response) return t
      return json(answer(ask, caller.name, t), 201)
    }

    if (resource === 'asks' && id && action === 'wait' && method === 'GET') {
      const ask = visible(id, caller)
      if (ask instanceof Response) return ask
      const params = new URL(req.url).searchParams
      const afterParam = params.get('after')
      const after = afterParam === null ? undefined : Number(afterParam)
      if (after !== undefined && !Number.isInteger(after)) return fail(400, 'after must be a revision number')
      const seconds = Math.max(0, Math.min(Number(params.get('timeout') ?? MAX_WAIT_SECONDS) || 0, MAX_WAIT_SECONDS))
      const deadline = now().getTime() + seconds * 1000
      for (;;) {
        const current = store.getAsk(id)!
        const answer = answerFor(current.messages, after)
        if (answer) return json({ status: 'answered', id, answer } satisfies WaitResult)
        const left = deadline - now().getTime()
        if (left <= 0 || req.signal.aborted) {
          const since = current.messages.filter(m => m.kind === 'question').at(-1)?.at ?? current.created
          const note = after !== undefined ? `no answer after revision ${after} yet` : 'the team is working on it; nothing has been answered yet'
          return json({ status: 'waiting', id, since, note } satisfies WaitResult)
        }
        await nextAnswer(id, left, req.signal)
      }
    }

    if (resource === 'keys') {
      if (caller.role !== 'admin') return fail(403, 'keys are for admins')
      if (!id && method === 'GET') return json(store.listKeys())
      if (!id && method === 'POST') {
        const b = await body(req)
        if (b instanceof Response) return b
        const name = typeof b.name === 'string' ? b.name.trim() : ''
        const role = (b.role ?? 'client') as Role
        if (!NAME.test(name)) return fail(400, 'a name is 1-60 letters, digits, spaces or . · @ ( ) _ -')
        if (!ROLES.includes(role)) return fail(400, `role is one of ${ROLES.join(', ')}`)
        const key = store.addKey(name, role, now())
        if (!key) return fail(409, `${name} already has a key`)
        log(`key added for ${name} (${role}) by ${caller.name}`)
        return json({ name, role, key }, 201)
      }
      if (id && method === 'DELETE') {
        const name = decodeURIComponent(id)
        const result = store.revokeKey(name)
        if (result === 'file') return fail(409, `${name}'s key comes from the host's keys file; remove it there`)
        if (result === 'unknown') return fail(404, `no key called ${name}`)
        log(`key revoked for ${name} by ${caller.name}`)
        return json({ revoked: name })
      }
    }

    return fail(404, 'no such endpoint')
  }

  /**
   * The team answers an ask from inside the post office (an agent's reply to the ask's id). Text for the
   * agent: what happened, or why not.
   */
  function answerFromTeam(askId: string, author: string, t: string): string {
    if (!ASK_ID.test(askId)) return `no ask ${askId}: an ask's id looks like sb-k3m9x2qa`
    const ask = store.getAsk(askId)
    if (!ask) return `no ask ${askId}`
    if (!t.trim()) return 'nothing to answer with'
    if (t.length > MAX_TEXT) return `too long: at most ${MAX_TEXT} characters`
    const message = answer(ask, author, t.trim())
    return `answer sent to ${ask.from} (revision ${message.revision}). A correction is another answer, and replaces it.`
  }

  return { fetch, answer: answerFromTeam }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname.replace(/\/+$/, '') || '/'

    if (path === '/healthz') return new Response('ok\n')
    if (path === '/install.sh') return new Response(installScript(config.publicUrl), { headers: { 'content-type': 'text/x-shellscript' } })
    // /sb.mjs is its old name, for install scripts fetched before the rename
    if (path === '/wstack.mjs' || path === '/sb.mjs') {
      if (!config.client) return fail(404, 'this server has no client to hand out')
      return new Response(Bun.file(config.client), { headers: { 'content-type': 'text/javascript' } })
    }
    if (path === '/') {
      return new Response(`wstack: ask an agent office something and get one answer back.\n\ninstall: curl -fsSL ${config.publicUrl.replace(/\/+$/, '')}/install.sh | sh\nthen:    wstack door authenticate <key>\n`, { headers: { 'content-type': 'text/plain' } })
    }

    const parts = path.split('/').filter(Boolean)
    if (parts[0] !== 'v1') return fail(404, 'no such endpoint')

    const auth = req.headers.get('authorization') ?? ''
    const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const caller = KEY.test(key) ? store.whoIs(key) : null
    if (!caller) return fail(401, 'a valid key is needed: Authorization: Bearer sbk_...')
    if (!take(`r:${caller.name}`, RATES.requests)) return fail(429, 'too many requests; slow down')

    try {
      return await handle(req, caller, parts.slice(1).map(decodeURIComponent))
    } catch (e) {
      log(`${req.method} ${path}: ${String(e)}`)
      return fail(500, 'the server failed; try again')
    }
  }
}

if (import.meta.main) {
  const path = process.argv[2] ?? process.env.SB_CONFIG
  if (!path) {
    console.error('usage: bun src/server.ts <config.json>')
    process.exit(2)
  }
  const config = JSON.parse(readFileSync(path, 'utf8')) as Config
  const store = new Store(config.db, config.keysFile ? readKeysFile(config.keysFile) : [])
  const discord = config.discord
    ? new Discord({ webhook: readFileSync(config.discord.webhookFile, 'utf8').trim(), guild: config.discord.guild })
    : undefined
  const app = createApp(config, { store, discord }).fetch
  const server = Bun.serve({
    hostname: config.host ?? '127.0.0.1',
    port: config.port ?? 8780,
    // a wait holds its request up to MAX_WAIT_SECONDS
    idleTimeout: MAX_WAIT_SECONDS + 20,
    fetch: app,
  })
  console.log(`sb listening on ${server.hostname}:${server.port}${discord ? ', posting to Discord' : ''}`)
}

export type { Message }
