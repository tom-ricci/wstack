/**
 * The front door: agents outside the office open lines to its agents over HTTP, with a key. It is
 * a program of the post office: the lines are the post office's (post-office/lines.ts), and this
 * only checks the caller's key, keeps to the limits, and passes each call on with its program
 * token, saying which caller it is for. It holds the keys and nothing else of the office's: no bot
 * token, no Claude login. See README.md.
 *
 * A person's own computer comes in here too, with a key of another kind: its wstack daemon
 * (parts/daemon) asks for what agents want done there and answers it (post-office/computers.ts).
 *
 *   bun frontdoor.ts                      serve (the config from $WSTACK_FRONT_DOOR)
 *   bun frontdoor.ts keys add <name>      make a key for a caller, and print it (once)
 *   bun frontdoor.ts keys list | revoke <name>
 *                                         with --computer, a computer's key instead
 *
 * With `connector`, it also serves its lines as an MCP server for apps like Claude and ChatGPT, on a
 * port of its own, so that only that can be put on the internet (connector.ts).
 *
 * The keys verbs are what `wstack door keys` runs, through kubectl exec: whoever may exec into
 * this pod is an admin.
 */

import type { JWTVerifyGetKey } from 'jose'
import { readFileSync } from 'node:fs'
import { Access, type AccessConfig } from './access.ts'
import { createConnector, MCP_PATH } from './connector.ts'
import { followKeysFiles, Keys } from './keys.ts'
import { SignIn } from './oauth.ts'
import { JOB_ID, LINE_ID, MAX_OUTPUT, MAX_TEXT, MAX_WAIT_SECONDS } from './protocol.ts'

export type Config = {
  host?: string
  port?: number
  /** The SQLite file the keys made here are kept in. */
  db: string
  /** Where callers reach this door, for the install script. */
  publicUrl: string
  /** Keys the host hands in (the chart's values, a Secret): files of [{ name, key }] or [{ name, hash }]. */
  keysFile?: string | string[]
  /** The built wstack CLI (dist/wstack.mjs), handed out at /wstack.mjs. */
  client?: string
  /**
   * The connector for apps (connector.ts), on a port of its own, and where the apps reach it; without it
   * there is none. People sign in to it with a front door key (oauth.ts) or, with `access`, through
   * Cloudflare Access and nothing else (access.ts).
   */
  connector?: { port?: number; publicUrl: string; access?: AccessConfig }
}

/** The post office, as this program reaches it: its address and the program token. */
export type PostOffice = { url: string; token: string; fetch?: typeof fetch }

export type Deps = {
  keys: Keys
  postOffice: PostOffice
  now?: () => number
  log?: (line: string) => void
  /** Cloudflare Access's signing keys, for a test that has its own. */
  accessSigners?: JWTVerifyGetKey
}

/**
 * Per key: 120 requests a minute, and 60 messages an hour (new lines and writes on them). A computer's
 * daemon sends the output of what runs there as it comes, so it gets more requests.
 */
const RATES = { requests: { size: 120, perMs: 60_000 }, messages: { size: 60, perMs: 3_600_000 }, computer: { size: 1200, perMs: 60_000 } }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const fail = (status: number, error: string) => json({ error }, status)
const bearer = (req: Request) => /^Bearer +(\S+)\s*$/i.exec(req.headers.get('authorization') ?? '')?.[1] ?? ''

export function installScript(publicUrl: string): string {
  const url = publicUrl.replace(/\/+$/, '')
  return `#!/bin/sh
# installs wstack, the command for talking to the office at ${url}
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
  const { keys, postOffice } = deps
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((line: string) => console.error(line))
  const send = postOffice.fetch ?? fetch
  const limits = new Map<string, { tokens: number; at: number }>()

  function take(key: string, rate: { size: number; perMs: number }): boolean {
    const t = now()
    const bucket = limits.get(key) ?? { tokens: rate.size, at: t }
    bucket.tokens = Math.min(rate.size, bucket.tokens + ((t - bucket.at) / rate.perMs) * rate.size)
    bucket.at = t
    limits.set(key, bucket)
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  /** A call to the post office's lines, for this caller; its answer passed back as it is. */
  const office = (method: string, path: string, caller: string, query: Record<string, string> = {}, body?: Record<string, unknown>) =>
    toOffice(method, path, method === 'GET' ? { caller, ...query } : {}, body ? { ...body, caller } : undefined)

  async function toOffice(method: string, path: string, query: Record<string, string>, body?: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const url = new URL(path, postOffice.url)
    url.search = new URLSearchParams(query).toString()
    try {
      const r = await send(url, {
        method,
        headers: { authorization: `Bearer ${postOffice.token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        ...(signal ? { signal } : {}),
      })
      return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } })
    } catch (e) {
      log(`the post office could not be reached: ${e}`)
      return fail(502, 'the office could not be reached; nothing was sent, try again later')
    }
  }

  async function body(req: Request, max = MAX_TEXT): Promise<Record<string, unknown> | Response> {
    const raw = await req.text()
    if (raw.length > max * 2) return fail(413, `too long: at most ${max} characters of text`)
    try {
      const parsed = JSON.parse(raw || '{}')
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : fail(400, 'the body must be a JSON object')
    } catch {
      return fail(400, 'the body is not JSON')
    }
  }

  const waitQuery = (url: URL) => {
    const q: Record<string, string> = {}
    const latest = url.searchParams.get('latest')
    if (latest && /^\d+$/.test(latest)) q.latest = latest
    const after = url.searchParams.get('after')
    if (after && /^\d+$/.test(after)) q.after = after
    const timeout = Number(url.searchParams.get('timeout') ?? 0)
    if (Number.isFinite(timeout) && timeout > 0) q.timeout = String(Math.min(timeout, MAX_WAIT_SECONDS))
    return q
  }

  async function handle(req: Request, url: URL, caller: string, parts: string[]): Promise<Response> {
    const [resource, id] = parts
    const method = req.method
    if (resource === 'me' && !id && method === 'GET') return json({ name: caller })
    if (resource === 'agents' && !id && method === 'GET') return office('GET', '/lines/agents', caller)
    if (resource !== 'lines') return fail(404, 'no such endpoint')

    if (!id) {
      if (method === 'GET') return office('GET', '/lines', caller, waitQuery(url))
      if (method === 'POST') {
        const b = await body(req)
        if (b instanceof Response) return b
        if (!take(`m:${caller}`, RATES.messages)) return fail(429, 'too many messages this hour; wait a while')
        return office('POST', '/lines', caller, {}, { to: b.to, text: b.text })
      }
      return fail(405, 'GET or POST')
    }
    if (!LINE_ID.test(id) || parts.length > 2) return fail(404, 'no such line')
    if (method === 'GET') return office('GET', `/lines/${id}`, caller, waitQuery(url))
    if (method === 'POST') {
      const b = await body(req)
      if (b instanceof Response) return b
      if (!take(`m:${caller}`, RATES.messages)) return fail(429, 'too many messages this hour; wait a while')
      return office('POST', `/lines/${id}`, caller, {}, { text: b.text })
    }
    return fail(405, 'GET or POST')
  }

  /** A computer's daemon: it says hello, asks for work, and says what became of it. */
  async function computer(req: Request, url: URL, name: string, parts: string[]): Promise<Response> {
    const [verb, id] = parts
    if (verb === 'me' && !id && req.method === 'GET') return json({ name })
    if (verb === 'work' && !id && req.method === 'GET') return toOffice('GET', '/computers/work', { computer: name, ...waitQuery(url) }, undefined, req.signal)
    if (req.method === 'POST' && ((verb === 'hello' && !id) || (verb === 'jobs' && id && JOB_ID.test(id) && parts.length === 2))) {
      const b = await body(req, MAX_OUTPUT)
      return b instanceof Response ? b : toOffice('POST', `/computers/${id ? `jobs/${id}` : 'hello'}`, { computer: name }, b)
    }
    return fail(404, 'no such endpoint')
  }

  const connector = createConnector({
    db: keys.db,
    now,
    call: (caller, method, path, sent) => {
      const url = new URL(path, 'http://door')
      const req = new Request(url, { method, ...(sent === undefined ? {} : { body: JSON.stringify(sent) }) })
      return handle(req, url, caller, url.pathname.split('/').filter(Boolean))
    },
  })

  // one way in to the connector or the other, never both
  const access = config.connector?.access ? new Access(config.connector.access, { now, log, signers: deps.accessSigners }) : null
  const signIn = config.connector && !access ? new SignIn({ publicUrl: config.connector.publicUrl, keys, now, log }) : null

  async function asApp(req: Request, caller: string): Promise<Response> {
    if (!take(`r:${caller}`, RATES.requests)) return fail(429, 'too many requests; slow down')
    return connector.fetch(req, caller)
  }

  return {
    /** What the connector's port serves. */
    async connect(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname
      if (path === '/healthz') return new Response('ok\n')
      try {
        if (access) {
          // Access serves the sign-in's pages itself, so there is nothing here but the connector
          if (path !== MCP_PATH) return fail(404, 'nothing here')
          const who = await access.whoIs(req)
          return 'caller' in who ? await asApp(req, who.caller) : fail(who.status, who.error)
        }
        if (!signIn) return fail(404, 'this door has no connector')
        if (path !== MCP_PATH) return (await signIn.fetch(req)) ?? fail(404, 'nothing here')
        // an app that signed in brings a token; one that can be given a key may just send that
        const token = bearer(req)
        const caller = keys.whoIs(token) ?? signIn.whoIs(token)
        if (!caller) return Response.json({ error: 'sign in, or send a front door key' }, { status: 401, headers: { 'www-authenticate': signIn.challenge(token !== '') } })
        return await asApp(req, caller)
      } catch (e) {
        log(`connector: ${String(e)}`)
        return fail(500, 'the door failed; try again')
      }
    },

    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url)
      const path = url.pathname.replace(/\/+$/, '') || '/'

      if (path === '/healthz') return new Response('ok\n')
      if (path === '/install.sh') return new Response(installScript(config.publicUrl), { headers: { 'content-type': 'text/x-shellscript' } })
      if (path === '/wstack.mjs') {
        if (!config.client) return fail(404, 'this door has no client to hand out')
        return new Response(Bun.file(config.client), { headers: { 'content-type': 'text/javascript' } })
      }
      if (path === '/') {
        return new Response(
          `wstack: talk to an agent office's agents, each on a line of your own.\n\ninstall: curl -fsSL ${config.publicUrl.replace(/\/+$/, '')}/install.sh | sh\nthen:    wstack door authenticate <key>\n`,
          { headers: { 'content-type': 'text/plain' } },
        )
      }
      const parts = path.split('/').filter(Boolean).map(decodeURIComponent)
      if (parts[0] !== 'v1') return fail(404, 'no such endpoint')
      const key = bearer(req)
      if (parts[1] === 'computer') {
        const name = key ? keys.whoIs(key, 'computer') : null
        if (!name) return fail(401, "a computer's key is needed: Authorization: Bearer wck_...")
        if (!take(`c:${name}`, RATES.computer)) return fail(429, 'too many requests; slow down')
        try {
          return await computer(req, url, name, parts.slice(2))
        } catch (e) {
          log(`${req.method} ${path}: ${String(e)}`)
          return fail(500, 'the door failed; try again')
        }
      }
      const caller = key ? keys.whoIs(key) : null
      if (!caller) return fail(401, 'a valid key is needed: Authorization: Bearer sbk_...')
      if (!take(`r:${caller}`, RATES.requests)) return fail(429, 'too many requests; slow down')
      try {
        return await handle(req, url, caller, parts.slice(1))
      } catch (e) {
        log(`${req.method} ${path}: ${String(e)}`)
        return fail(500, 'the door failed; try again')
      }
    },
  }
}

function readConfig(): Config {
  const path = process.env.WSTACK_FRONT_DOOR
  if (!path) throw new Error('WSTACK_FRONT_DOOR names the config file')
  return JSON.parse(readFileSync(path, 'utf8')) as Config
}

if (import.meta.main) {
  const config = readConfig()
  const keys = new Keys(config.db)
  const lookAgain = followKeysFiles([config.keysFile ?? []].flat(), keys, line => console.error(`wstack front door: ${line}`))
  const args = process.argv.slice(2)
  const kind = args.includes('--computer') ? 'computer' : 'caller'
  const [verb, sub, name] = args.filter(a => a !== '--computer')
  if (verb === 'keys') {
    try {
      if (sub === 'add' && name) console.log(keys.add(name, kind))
      else if (sub === 'list') console.log(JSON.stringify(keys.list()))
      else if (sub === 'revoke' && name) {
        const result = keys.revoke(name, kind)
        if (result === 'file') throw new Error(`${name}'s key comes from the chart's values or the keys file: take it out there`)
        if (result === 'unknown') throw new Error(`no ${kind === 'computer' ? "computer's " : ''}key called ${name}`)
        console.log(`revoked ${name}`)
      } else throw new Error('keys add <name> [--computer] | keys list | keys revoke <name> [--computer]')
    } catch (e) {
      console.error(`wstack door: ${e instanceof Error ? e.message : e}`)
      process.exit(1)
    }
    process.exit(0)
  }
  const url = process.env.WSTACK_POST_OFFICE
  const tokenFile = process.env.WSTACK_PROGRAM_TOKEN_FILE
  const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : (process.env.WSTACK_PROGRAM_TOKEN ?? '')
  if (!url || !token) throw new Error('WSTACK_POST_OFFICE and a program token (WSTACK_PROGRAM_TOKEN_FILE or WSTACK_PROGRAM_TOKEN) are needed')
  setInterval(lookAgain, 5000)
  const app = createApp(config, { keys, postOffice: { url, token } })
  const server = Bun.serve({ hostname: config.host ?? '0.0.0.0', port: config.port ?? 8780, idleTimeout: MAX_WAIT_SECONDS + 20, fetch: app.fetch })
  console.error(`wstack front door: listening on ${server.hostname}:${server.port}, for the post office at ${url}`)
  if (config.connector) {
    const apps = Bun.serve({ hostname: config.host ?? '0.0.0.0', port: config.connector.port ?? 8781, idleTimeout: MAX_WAIT_SECONDS + 20, maxRequestBodySize: 256 * 1024, fetch: app.connect })
    console.error(`wstack front door: the connector for apps is on ${apps.hostname}:${apps.port}`)
  }
}
