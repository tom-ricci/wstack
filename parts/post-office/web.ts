/**
 * web_read: a public page an agent couldn't fetch the normal way, read through context.dev
 * (https://docs.context.dev), which renders it in a browser of its own behind its own proxies.
 *
 * The post office holds the API key; agents never see it, and a call is the only way they spend the
 * office's credits. Each agent has a daily cap and the office a monthly one. A page read in the last
 * hour comes from the cache here and costs nothing. Every call is logged (agent, host, credits,
 * outcome), so `status` can say what is left.
 *
 * The URL goes to a third party, so a private address (loopback, a private network, the mesh, a
 * cluster or mDNS name) is refused, and so is a URL that looks like it carries a credential.
 */

import { Database } from 'bun:sqlite'
import { readFileSync } from 'fs'
import { isIP } from 'net'

export type WebOptions = {
  /** The SQLite file with the cache and the log of calls. */
  db: string
  /** The file holding the API key (a Restricted key with data:execute is enough). */
  keyFile: string
  /** Most credits one agent spends in a day (UTC). Default 30. */
  perAgentDaily?: number
  /** Most credits the office spends in a calendar month (UTC). Default 1000. */
  monthly?: number
  /** Requests to context.dev at once (the plan's concurrency: 2 on Free). Default 2. */
  concurrency?: number
  /** Hosts refused besides the private ones, as suffixes (`example.internal` refuses its subdomains too). */
  blockedHosts?: string[]
  /** context.dev's API, for tests. */
  api?: string
  fetch?: typeof fetch
  now?: () => number
  log?: (line: string) => void
}

export type Page = {
  url: string
  title?: string
  markdown: string
  /** A PNG of the page, base64, when one was asked for. */
  screenshot?: string
  credits: number
  cached: boolean
}

export type WebUsage = { agentToday: number; perAgentDaily: number; officeMonth: number; monthly: number }

/** Why a URL may not go to context.dev, or null when it may. */
export function refusal(raw: string, blockedHosts: string[] = []): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'not a URL'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'only http and https pages'
  if (url.username || url.password) return 'the URL has a user name or password in it'
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (privateHost(host)) return `${host} is a private address`
  if (blockedHosts.some(b => host === b.toLowerCase() || host.endsWith(`.${b.toLowerCase()}`))) return `${host} is blocked here`
  for (const [key] of url.searchParams) {
    if (SECRET_PARAM.test(key)) return `the URL carries what looks like a credential (${key}=)`
  }
  if (SECRET_PARAM.test(url.hash.slice(1).split('=')[0] ?? '')) return 'the URL carries what looks like a credential'
  return null
}

// query parameters that usually carry a secret (a signed link, a token, a session)
const SECRET_PARAM = /^(access_?token|token|api_?key|key|secret|client_secret|password|passwd|pwd|auth|authorization|sig|signature|x-amz-signature|x-amz-credential|x-goog-signature|session|sessionid|sid|code|jwt)$/i

const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'svc', 'cluster.local', 'ts.net', 'home.arpa', 'test', 'invalid']

function privateHost(host: string): boolean {
  if (!host.includes('.') && isIP(host) === 0) return true // a bare name resolves only inside a network
  if (PRIVATE_SUFFIXES.some(s => host === s || host.endsWith(`.${s}`))) return true
  const v = isIP(host)
  if (v === 4) return privateV4(host)
  if (v === 6) {
    const h = host.toLowerCase()
    // an IPv4 address inside IPv6 (::ffff:10.0.0.1, which URL writes as ::ffff:a00:1)
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)
    if (dotted) return privateV4(dotted[1]!)
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h)
    if (hex) {
      const [hi, lo] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)]
      return privateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
    }
    return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('ff')
  }
  return false
}

function privateV4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number) as [number, number]
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT, and meshes like Tailscale and WARP
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

const HOUR = 60 * 60_000

export class Web {
  private db: Database
  private running = 0
  private waiting: (() => void)[] = []
  private readonly perAgentDaily: number
  private readonly monthly: number
  private readonly concurrency: number
  private readonly api: string
  private readonly get: typeof fetch
  private readonly now: () => number
  private readonly log: (line: string) => void

  constructor(private readonly options: WebOptions) {
    this.db = new Database(options.db, { create: true, strict: true })
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    this.db.exec(`CREATE TABLE IF NOT EXISTS calls (at INTEGER NOT NULL, agent TEXT NOT NULL, host TEXT NOT NULL, credits INTEGER NOT NULL, outcome TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS calls_at ON calls (at);
      CREATE TABLE IF NOT EXISTS cache (url TEXT PRIMARY KEY, at INTEGER NOT NULL, title TEXT, markdown TEXT NOT NULL)`)
    this.perAgentDaily = options.perAgentDaily ?? 30
    this.monthly = options.monthly ?? 1000
    this.concurrency = Math.max(1, options.concurrency ?? 2)
    this.api = (options.api ?? 'https://api.context.dev').replace(/\/$/, '')
    this.get = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
  }

  /** What has been spent: by this agent today, and by the office this month. */
  usage(agent: string): WebUsage {
    const now = new Date(this.now())
    const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
    const sum = (sql: string, ...args: (string | number)[]) => (this.db.query(sql).get(...args) as { n: number | null }).n ?? 0
    return {
      agentToday: sum('SELECT SUM(credits) AS n FROM calls WHERE agent = ? AND at >= ?', agent, day),
      perAgentDaily: this.perAgentDaily,
      officeMonth: sum('SELECT SUM(credits) AS n FROM calls WHERE at >= ?', month),
      monthly: this.monthly,
    }
  }

  /** Reads a page for an agent. Throws, with a reason the agent can act on, when it may not or cannot. */
  async read(agent: string, raw: string, opts: { screenshot?: boolean; waitMs?: number } = {}): Promise<Page> {
    const refused = refusal(raw, this.options.blockedHosts)
    if (refused) throw new Error(`not read: ${refused}. web_read sends the URL to context.dev, so it is only for public pages.`)
    const url = new URL(raw).toString()
    const host = new URL(url).hostname

    if (!opts.screenshot) {
      const hit = this.db.query('SELECT title, markdown FROM cache WHERE url = ? AND at > ?').get(url, this.now() - HOUR) as { title: string | null; markdown: string } | null
      if (hit) {
        this.record(agent, host, 0, 'cached')
        return { url, ...(hit.title ? { title: hit.title } : {}), markdown: hit.markdown, credits: 0, cached: true }
      }
    }

    // a scrape is 1 credit, a screenshot with it included
    const expected = 1
    const used = this.usage(agent)
    if (used.agentToday + expected > this.perAgentDaily)
      throw new Error(`not read: you have used ${used.agentToday} of your ${this.perAgentDaily} web_read credits today (UTC). Ask an admin if you need more.`)
    if (used.officeMonth + expected > this.monthly)
      throw new Error(`not read: the office has used ${used.officeMonth} of its ${this.monthly} web_read credits this month. Ask an admin if you need more.`)

    await this.slot()
    try {
      const page = await this.scrape(url, opts)
      this.record(agent, host, page.credits, 'ok')
      this.db.query('INSERT OR REPLACE INTO cache (url, at, title, markdown) VALUES (?, ?, ?, ?)').run(url, this.now(), page.title ?? null, page.markdown)
      this.db.query('DELETE FROM cache WHERE at <= ?').run(this.now() - HOUR)
      return page
    } catch (e) {
      const failure = e as Error & { credits?: number }
      this.record(agent, host, failure.credits ?? 0, `failed: ${failure.message}`.slice(0, 300))
      throw e
    } finally {
      this.release()
    }
  }

  private record(agent: string, host: string, credits: number, outcome: string): void {
    this.db.query('INSERT INTO calls (at, agent, host, credits, outcome) VALUES (?, ?, ?, ?, ?)').run(this.now(), agent, host, credits, outcome)
    this.log(`web_read: ${agent} ${host} ${credits} credit(s) ${outcome}`)
  }

  private key(): string {
    // read on each call, so a new key reaches the post office without a restart
    return readFileSync(this.options.keyFile, 'utf8').trim()
  }

  private async scrape(url: string, opts: { screenshot?: boolean; waitMs?: number }): Promise<Page> {
    const body = {
      url,
      formats: { markdown: true, ...(opts.screenshot ? { screenshot: true } : {}) },
      ...(opts.waitMs ? { sharedParams: { waitFor: Math.min(Math.max(0, Math.round(opts.waitMs)), 30_000) } } : {}),
      timeoutOpts: { milliseconds: 60_000, behavior: 'fail' },
      // context.dev's own cache keeps pages for 3 days by default: an agent wants the page as it is now
      maxAgeMs: HOUR,
    }
    let response: Response
    try {
      response = await this.get(`${this.api}/v1/web/scrape`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.key()}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
      })
    } catch (e) {
      throw new Error(`context.dev didn't answer: ${e instanceof Error ? e.message : e}`)
    }
    const text = await response.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (!response.ok) {
      const message = Array.isArray(json?.message) ? json.message.map((m: { message?: string }) => m.message).join('; ') : json?.message
      const why = json?.error_code ? `${json.error_code}${message ? `: ${message}` : ''}` : `HTTP ${response.status}`
      if (response.status === 402) throw new Error(`context.dev refused: ${why}. The office's context.dev plan is out of credits; tell an admin.`)
      if (response.status === 429) throw new Error(`context.dev refused: ${why}. Try again in a minute.`)
      throw new Error(`context.dev refused: ${why}`)
    }
    return parseScrape(url, json)
  }

  private slot(): Promise<void> {
    if (this.running < this.concurrency) {
      this.running++
      return Promise.resolve()
    }
    return new Promise(resolve => this.waiting.push(resolve))
  }

  private release(): void {
    const next = this.waiting.shift()
    if (next) next()
    else this.running--
  }
}

/**
 * A scrape's answer, as context.dev sends it, as a page: each format is { requested, success, data }
 * (with error_code and message when it failed), the title is metadata.title, the screenshot a data
 * URL. Throws when there is no markdown, with what it was charged (a page that isn't there still
 * costs its base credit).
 */
export function parseScrape(url: string, json: any): Page {
  const markdown = json?.markdown
  const charged = json?.key_metadata?.credits_consumed
  if (!markdown?.success || typeof markdown.data !== 'string' || markdown.data.trim() === '') {
    const code = markdown?.error_code ?? (markdown?.success ? 'EMPTY_PAGE' : 'NO_MARKDOWN')
    const credits = typeof charged === 'number' ? charged : code === 'NOT_FOUND' || code === 'WEBSITE_NOT_FOUND' ? 1 : 0
    throw Object.assign(new Error(`context.dev couldn't read it: ${code}${markdown?.message ? ` (${markdown.message})` : ''}`), { credits })
  }
  const title = json?.metadata?.title
  const shot = json?.screenshot?.success ? json.screenshot.data : undefined
  const screenshot = typeof shot === 'string' ? shot.replace(/^data:[^,]*;base64,/, '') : undefined
  return {
    url,
    ...(typeof title === 'string' && title ? { title } : {}),
    markdown: markdown.data,
    ...(screenshot ? { screenshot } : {}),
    credits: typeof charged === 'number' ? charged : 1,
    cached: false,
  }
}
