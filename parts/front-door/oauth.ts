/**
 * Signing in to the connector (connector.ts). Apps like ChatGPT only know OAuth, so the door is a
 * small OAuth server for itself: the app sends its person here, they paste a front door key, and the
 * app goes away with tokens that stand for that key. A revoked key takes its tokens with it.
 *
 * It follows the MCP authorization spec as Claude and ChatGPT use it: metadata to find it by (RFC
 * 9728, 8414), clients that register themselves (RFC 7591), the code flow with PKCE, `iss` in the
 * answer (RFC 9207) and refresh tokens that change at every use.
 *
 * Anyone on the internet can reach these pages, so nothing is kept for someone without a key: a
 * client's registration is in its own id, signed. Tokens are kept as hashes, like keys.
 */

import type { Database } from 'bun:sqlite'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { hashKey, type Keys } from './keys.ts'
import { MCP_PATH } from './connector.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** From the key being pasted to the app fetching its tokens. */
const CODE_FOR = 5 * MINUTE
const ACCESS_FOR = 60 * MINUTE
/** An app not used for this long has to sign in again. */
const REFRESH_FOR = 90 * DAY
/** A refresh token works this much longer after its first use: the answer may have got lost, or two may ask at once. */
const GRACE = 2 * MINUTE
/** Used after that, it is somebody else's copy, and the app is signed out. Known for this long. */
const REMEMBERED_FOR = 7 * DAY

const AUTHORIZE = '/oauth/authorize'
const TOKEN = '/oauth/token'
const REGISTER = '/oauth/register'
const RESOURCE_METADATA = '/.well-known/oauth-protected-resource'
const SERVER_METADATA = '/.well-known/oauth-authorization-server'

/** Where an app may have its person sent back to. Nobody else can have a code sent to them. */
const REDIRECTS = [
  /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/,
  /^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/,
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[\w-]+$/,
]
/** An app on the person's own computer (Claude Code, say) listens on a port that is new each time. */
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/[\w./-]*)?$/

const allowed = (uri: string) => uri.length <= 300 && (LOOPBACK.test(uri) || REDIRECTS.some(r => r.test(uri)))
const withoutPort = (uri: string) => (LOOPBACK.test(uri) ? uri.replace(/:\d+(?=\/|$)/, '') : uri)

type Client = { name: string; redirects: string[] }
type Code = { key: string; client: string; redirect: string; challenge: string; until: number }
type TokenRow = { hash: string; grant_id: string; kind: string; key: string; client: string; expires: number; retired: number | null }

const sha256 = (text: string) => createHash('sha256').update(text).digest()
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b)
const secret = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`
const noStore = { 'cache-control': 'no-store' }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: noStore })
const refuse = (error: string, description: string, status = 400) => json({ error, error_description: description }, status)

export class SignIn {
  private readonly issuer: string
  private readonly resource: string
  private readonly signing: Buffer
  /** Codes on their way, by their hash. Only someone with a key makes one, and it is gone within minutes. */
  private codes = new Map<string, Code>()

  constructor(private deps: { publicUrl: string; keys: Keys; now: () => number; log: (line: string) => void }) {
    const url = new URL(deps.publicUrl)
    if (url.pathname !== '/' || url.search || url.hash) throw new Error("the connector's publicUrl is an address without a path, such as https://connect.example.com")
    this.issuer = url.origin
    this.resource = `${this.issuer}${MCP_PATH}`
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS connector_signing (secret TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS connector_tokens (
        hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, client TEXT NOT NULL,
        expires INTEGER NOT NULL, retired INTEGER
      );
    `)
    this.db.query('INSERT INTO connector_signing SELECT ? WHERE NOT EXISTS (SELECT 1 FROM connector_signing)').run(randomBytes(32).toString('hex'))
    this.signing = Buffer.from((this.db.query('SELECT secret FROM connector_signing').get() as { secret: string }).secret, 'hex')
  }

  private get db(): Database {
    return this.deps.keys.db
  }

  /** Whose an access token is, or null for one that is unknown or too old, or whose key was revoked. */
  whoIs(token: string): string | null {
    const row = this.row(token, 'access')
    return row ? this.deps.keys.whoHas(row.key) : null
  }

  /** What a request without a good token is told: where to sign in. */
  challenge(had: boolean): string {
    return `Bearer ${had ? 'error="invalid_token", ' : ''}resource_metadata="${this.issuer}${RESOURCE_METADATA}${MCP_PATH}"`
  }

  /** The sign-in's own pages, or null for any other path. */
  async fetch(req: Request): Promise<Response | null> {
    const url = new URL(req.url)
    const only = (method: string) => (req.method === method ? null : new Response(`${method} only\n`, { status: 405, headers: { allow: method } }))
    switch (url.pathname) {
      case RESOURCE_METADATA:
      case `${RESOURCE_METADATA}${MCP_PATH}`:
        return only('GET') ?? Response.json({ resource: this.resource, authorization_servers: [this.issuer], bearer_methods_supported: ['header'], resource_name: 'wstack' })
      case SERVER_METADATA:
        return only('GET') ?? Response.json({
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}${AUTHORIZE}`,
          token_endpoint: `${this.issuer}${TOKEN}`,
          registration_endpoint: `${this.issuer}${REGISTER}`,
          response_types_supported: ['code'],
          response_modes_supported: ['query'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
          code_challenge_methods_supported: ['S256'],
          // every sign-in gets a refresh token, but ChatGPT only counts on one where this is listed
          scopes_supported: ['offline_access'],
          authorization_response_iss_parameter_supported: true,
        })
      case REGISTER:
        return only('POST') ?? this.register(await req.text())
      case AUTHORIZE:
        if (req.method === 'POST') return this.authorize(url, new URLSearchParams(await req.text()).get('key')?.trim() ?? '')
        return only('GET') ?? this.authorize(url)
      case TOKEN:
        return only('POST') ?? this.token(new URLSearchParams(await req.text()))
      default:
        return null
    }
  }

  // clients: who an app says it is, and where its person is sent back to

  private register(body: string): Response {
    let asked: { redirect_uris?: unknown; client_name?: unknown }
    try {
      asked = JSON.parse(body) ?? {}
    } catch {
      return refuse('invalid_client_metadata', 'the body is not JSON')
    }
    const redirects = asked.redirect_uris
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 5 || !redirects.every(r => typeof r === 'string' && allowed(r))) {
      return refuse('invalid_redirect_uri', 'only Claude, ChatGPT and apps on your own computer can connect')
    }
    const name = (typeof asked.client_name === 'string' ? asked.client_name : '').replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, 40) || 'An app'
    const client: Client = { name, redirects }
    return json({
      client_id: this.sign(client),
      client_name: name,
      redirect_uris: redirects,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }, 201)
  }

  private mac(text: string): Buffer {
    return createHmac('sha256', this.signing).update(text).digest()
  }

  private sign(client: Client): string {
    const body = Buffer.from(JSON.stringify(client)).toString('base64url')
    return `${body}.${this.mac(body).toString('base64url')}`
  }

  private client(id: string | null): Client | null {
    const [body, mac, more] = (id ?? '').split('.')
    if (!body || !mac || more !== undefined || !same(this.mac(body), Buffer.from(mac, 'base64url'))) return null
    return JSON.parse(Buffer.from(body, 'base64url').toString()) as Client
  }

  // signing in: the page, and the code the app gets for the key

  private authorize(url: URL, key?: string): Response {
    const q = url.searchParams
    const id = q.get('client_id')
    const client = this.client(id)
    const redirect = q.get('redirect_uri') ?? ''
    // nobody is sent anywhere before it is sure that the app registered that address
    if (!client || !allowed(redirect) || !client.redirects.some(r => withoutPort(r) === withoutPort(redirect))) {
      return page('This link doesn’t work', '<p>Go back to the app and connect it again from there.</p>', { status: 400 })
    }
    const back = (answer: Record<string, string>) => {
      const to = new URL(redirect)
      const state = q.get('state')
      for (const [k, v] of Object.entries({ ...answer, ...(state === null ? {} : { state }), iss: this.issuer })) to.searchParams.set(k, v)
      return new Response(null, { status: 303, headers: { location: to.href, 'referrer-policy': 'no-referrer', ...noStore } })
    }
    const challenge = q.get('code_challenge') ?? ''
    if (q.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' })
    if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) return back({ error: 'invalid_request', error_description: 'PKCE with S256 is needed' })
    if (!this.isForUs(q.get('resource'))) return back({ error: 'invalid_target' })

    const caller = key ? this.deps.keys.whoIs(key) : null
    if (key === undefined || !caller) return signInPage(client, redirect, key !== undefined)

    const now = this.deps.now()
    for (const [hash, c] of this.codes) if (c.until <= now) this.codes.delete(hash)
    const code = secret('')
    this.codes.set(hashKey(code), { key: hashKey(key), client: hashKey(id!), redirect, challenge, until: now + CODE_FOR })
    this.deps.log(`connector: ${client.name} signed in as ${caller}`)
    return back({ code })
  }

  /** What the app wants in to is this connector (or it doesn't say): a token for another place is no business of ours. */
  private isForUs(resource: string | null): boolean {
    return resource === null || [this.resource, this.issuer].includes(resource.replace(/\/$/, ''))
  }

  // tokens

  private token(form: URLSearchParams): Response {
    if (!this.isForUs(form.get('resource'))) return refuse('invalid_target', `tokens here are for ${this.resource}`)
    const client = hashKey(form.get('client_id') ?? '')
    switch (form.get('grant_type')) {
      case 'authorization_code': {
        const hash = hashKey(form.get('code') ?? '')
        const code = this.codes.get(hash)
        // it works once, whoever brings it
        this.codes.delete(hash)
        const proven = code && same(sha256(form.get('code_verifier') ?? ''), Buffer.from(code.challenge, 'base64url'))
        if (!proven || code.until <= this.deps.now() || code.client !== client || code.redirect !== form.get('redirect_uri')) {
          return refuse('invalid_grant', 'the code is not valid, or not anymore')
        }
        return this.issue({ grant_id: randomBytes(12).toString('hex'), key: code.key, client })
      }
      case 'refresh_token': {
        const token = form.get('refresh_token') ?? ''
        const row = this.row(token, 'refresh')
        if (!row || row.client !== client) return refuse('invalid_grant', 'the refresh token is not valid, or not anymore')
        const now = this.deps.now()
        if (row.retired !== null && row.retired + GRACE <= now) {
          this.db.query('DELETE FROM connector_tokens WHERE grant_id = ?').run(row.grant_id)
          this.deps.log('connector: a refresh token was used again long after its first use, so that app was signed out')
          return refuse('invalid_grant', 'the refresh token was used already')
        }
        if (row.retired === null) this.db.query('UPDATE connector_tokens SET retired = ?, expires = ? WHERE hash = ?').run(now, now + REMEMBERED_FOR, row.hash)
        return this.issue(row)
      }
      default:
        return refuse('unsupported_grant_type', 'authorization_code or refresh_token')
    }
  }

  private issue(to: Pick<TokenRow, 'grant_id' | 'key' | 'client'>): Response {
    if (!this.deps.keys.whoHas(to.key)) return refuse('invalid_grant', 'the key was revoked')
    const now = this.deps.now()
    this.db.query('DELETE FROM connector_tokens WHERE expires <= ?').run(now)
    const make = (kind: 'access' | 'refresh', prefix: string, lasts: number) => {
      const token = secret(prefix)
      this.db.query('INSERT INTO connector_tokens VALUES (?, ?, ?, ?, ?, ?, NULL)').run(hashKey(token), to.grant_id, kind, to.key, to.client, now + lasts)
      return token
    }
    return json({
      access_token: make('access', 'wat_', ACCESS_FOR),
      token_type: 'Bearer',
      expires_in: ACCESS_FOR / 1000,
      refresh_token: make('refresh', 'wrt_', REFRESH_FOR),
      scope: 'offline_access',
    })
  }

  private row(token: string, kind: 'access' | 'refresh'): TokenRow | null {
    const row = this.db.query('SELECT * FROM connector_tokens WHERE hash = ? AND kind = ?').get(hashKey(token), kind) as TokenRow | null
    return row && row.expires > this.deps.now() ? row : null
  }
}

// the page

const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

const STYLE = `
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif }
body { max-width: 26rem; margin: 0 auto; padding: 12vh 1.25rem 2rem }
h1 { font-size: 1.35rem; line-height: 1.3; margin: 0 0 1rem }
p { margin: 0 0 1rem }
label { display: block; font-weight: 600; margin: 1.5rem 0 .35rem }
input, button { box-sizing: border-box; width: 100%; font: inherit; padding: .65rem .75rem; border-radius: .5rem; border: 1px solid GrayText }
button { margin-top: 1rem; border: 0; background: light-dark(#1a1a1a, #f2f2f2); color: light-dark(#fff, #111); font-weight: 600; cursor: pointer }
.wrong { color: light-dark(#b3261e, #ff8a80); margin: .5rem 0 0 }
.hint { font-size: .875rem; margin: .5rem 0 0; opacity: .8 }
code { font-size: .9em }
`

function page(title: string, body: string, o: { status?: number; formTo?: string } = {}): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${STYLE}</style><h1>${title}</h1>${body}</html>`,
    {
      status: o.status ?? 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        // the browser holds the redirect after the form to form-action too, so the app's address is in it
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${o.formTo ? `'self' ${o.formTo}` : "'none'"}; frame-ancestors 'none'; base-uri 'none'`,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        ...noStore,
      },
    },
  )
}

function signInPage(client: Client, redirect: string, wrong: boolean): Response {
  const to = new URL(redirect)
  // the app names itself, so the address is what to go by
  const where = LOOPBACK.test(redirect) ? 'an app on this computer' : to.host
  return page(
    `Connect ${escape(client.name)} to your agents`,
    `<p>It will be able to send messages to this office’s agents and read their answers to it. It can’t see Discord or approve anything.</p>
<p>After this you go back to <strong>${escape(where)}</strong>. Only go on if you just started this there yourself.</p>
<form method="post">
<label for="key">Front door key</label>
<input id="key" name="key" type="password" placeholder="sbk_…" autocomplete="current-password" autocapitalize="off" spellcheck="false" required autofocus>
${wrong ? '<p class="wrong" role="alert">That key doesn’t work. It starts with sbk_ and may have been revoked.</p>' : ''}
<p class="hint">An admin makes one with <code>wstack door keys add &lt;name&gt;</code>. Use a key of its own for each app: agents see its name, and revoking it disconnects the app.</p>
<button>Connect</button>
</form>`,
    { status: wrong ? 403 : 200, formTo: to.origin },
  )
}
