/**
 * The connector behind Cloudflare Access: the other way to sign in to it, in place of a front door key
 * (oauth.ts). With Access's Managed OAuth, Cloudflare is the OAuth server. The app signs its person in
 * there, Access's policy says who may, and every request that gets through carries a token Access
 * signed, which says who it is.
 *
 * That token is checked here too, and nothing else lets anyone in: the connector's port can also be
 * reached from inside the cluster, where no request has come past Access.
 */

import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { NAME } from './protocol.ts'

/** The header Access puts its token in, over any that a client sent. */
export const ASSERTION = 'cf-access-jwt-assertion'

const TEAM = /^[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/
const AUDIENCE = /^[0-9a-f]{64}$/
/** Access's tokens are about 1 kB. */
const MAX_TOKEN = 8192

export type AccessConfig = {
  /** The Zero Trust team's domain: example.cloudflareaccess.com. */
  team: string
  /** The AUD tag of the Access application in front of the connector: a token for another one is no good here. */
  audience: string
  /** The proxy to fetch Access's signing keys through, when this program can't reach the internet itself. */
  proxy?: string
}

/** Who a request is from, or why it is refused. */
export type Who = { caller: string } | { status: 401 | 403 | 503; error: string }

export class Access {
  private readonly signers: JWTVerifyGetKey

  /** `signers` are Access's keys: fetched from the team's domain and kept, unless a test brings its own. */
  constructor(private config: AccessConfig, private deps: { now: () => number; log: (line: string) => void; signers?: JWTVerifyGetKey }) {
    if (!TEAM.test(config.team)) throw new Error("the connector's access.team is a Zero Trust team's domain, such as example.cloudflareaccess.com")
    if (!AUDIENCE.test(config.audience)) throw new Error("the connector's access.audience is the Access application's AUD tag: 64 hex digits")
    const { proxy } = config
    this.signers = deps.signers ?? createRemoteJWKSet(new URL(`https://${config.team}/cdn-cgi/access/certs`), {
      [customFetch]: (url, init) => fetch(url, { ...init, ...(proxy ? { proxy } : {}) } as RequestInit),
    })
  }

  async whoIs(req: Request): Promise<Who> {
    const token = req.headers.get(ASSERTION)
    if (!token) return { status: 401, error: 'sign in through Cloudflare Access' }
    if (token.length > MAX_TOKEN) return { status: 401, error: "the Access token isn't valid" }
    let email: unknown
    try {
      const { payload } = await jwtVerify(token, this.signers, {
        issuer: `https://${this.config.team}`,
        audience: this.config.audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'iat'],
        clockTolerance: 5,
        currentDate: new Date(this.deps.now()),
      })
      email = payload.email
    } catch (e) {
      // what jose itself finds wrong is the token's fault, but for keys it couldn't get
      if (e instanceof errors.JOSEError && !(e instanceof errors.JWKSTimeout) && e.code !== 'ERR_JOSE_GENERIC') return { status: 401, error: "the Access token isn't valid" }
      this.deps.log(`connector: Access's signing keys could not be fetched: ${e instanceof Error ? e.message : e}`)
      return { status: 503, error: "the Access token can't be checked right now; try again" }
    }
    // a service token has no email: it is a machine's, and this is for people's apps
    const caller = typeof email === 'string' ? email.toLowerCase() : ''
    if (!caller.includes('@') || !NAME.test(caller)) return { status: 403, error: 'the Access token names no person' }
    return { caller }
  }
}
