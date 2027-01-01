import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose'
import { Access, ASSERTION } from './access.ts'
import { createApp } from './frontdoor.ts'
import { Keys } from './keys.ts'

const TEAM = 'example.cloudflareaccess.com'
const AUDIENCE = 'ab'.repeat(32)
const NOW = Date.now()
const seconds = Math.floor(NOW / 1000)

const ours = await generateKeyPair('RS256')
const others = await generateKeyPair('RS256')
const signers = createLocalJWKSet({ keys: [{ ...(await exportJWK(ours.publicKey)), kid: 'k1', alg: 'RS256' }] })

/** A token as Access signs one, with what a test wants different. */
const token = (o: { claims?: Record<string, unknown>; audience?: string; issuer?: string; until?: number; key?: CryptoKey } = {}) =>
  new SignJWT({ email: 'Kim@Example.com', type: 'app', ...o.claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(o.issuer ?? `https://${TEAM}`)
    .setAudience([o.audience ?? AUDIENCE])
    .setIssuedAt(seconds - 10)
    .setExpirationTime(o.until ?? seconds + 300)
    .sign(o.key ?? ours.privateKey)

/** The connector behind Access, and who the post office was told each call is for. */
function connector(keysFrom: JWTVerifyGetKey = signers) {
  const keys = new Keys(join(mkdtempSync(join(tmpdir(), 'access-')), 'keys.sqlite'))
  const callers: (string | null)[] = []
  const logged: string[] = []
  const postOffice = (async (input: URL) => {
    callers.push(new URL(input).searchParams.get('caller'))
    return Response.json({ agents: [{ id: 'ada', name: 'Ada' }] })
  }) as unknown as typeof fetch
  const app = createApp(
    { db: '', publicUrl: 'http://door.test', connector: { publicUrl: 'https://connect.test', access: { team: TEAM, audience: AUDIENCE } } },
    { keys, now: () => NOW, log: line => logged.push(line), accessSigners: keysFrom, postOffice: { url: 'http://po', token: 't', fetch: postOffice } },
  )
  const ask = (headers: Record<string, string>, path = '/mcp') =>
    app.connect(new Request(`https://connect.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } }),
    }))
  return { app, keys, ask, callers, logged }
}

describe('the connector behind Cloudflare Access', () => {
  test("the person Access let in is the caller, by their email", async () => {
    const { ask, callers } = connector()
    const r = await ask({ [ASSERTION]: await token() })
    expect(r.status).toBe(200)
    expect(await r.text()).toContain('Ada')
    expect(callers).toEqual(['kim@example.com'])
    expect((await ask({ [ASSERTION]: await token({ claims: { email: 'kim+claude@example.com' } }) })).status).toBe(200)
  })

  test('without a good token nobody gets in, and the post office hears nothing', async () => {
    const { ask, callers, logged } = connector()
    const none = await ask({})
    expect(none.status).toBe(401)
    // where to sign in is for Access to say, which stands in front
    expect(none.headers.has('www-authenticate')).toBe(false)
    const bad: Record<string, string> = {
      'not a token': 'hello',
      'signed by someone else': await token({ key: others.privateKey }),
      'for another application': await token({ audience: 'cd'.repeat(32) }),
      "another team's": await token({ issuer: 'https://other.cloudflareaccess.com' }),
      'too old': await token({ until: seconds - 60 }),
      unsigned: `${btoa('{"alg":"none"}')}.${btoa(JSON.stringify({ email: 'kim@example.com', iss: `https://${TEAM}`, aud: AUDIENCE, iat: seconds, exp: seconds + 60 }))}.`,
      'far too long': 'a'.repeat(10_000),
    }
    for (const [what, value] of Object.entries(bad)) expect([what, (await ask({ [ASSERTION]: value })).status]).toEqual([what, 401])
    expect(callers).toEqual([])
    // the log says what was wrong, and never the token
    expect(logged[0]).toContain('no Access token')
    expect(logged.join('\n')).toContain('ERR_JWT_CLAIM_VALIDATION_FAILED (aud: check_failed)')
    expect(logged.join('\n')).toContain('ERR_JWT_EXPIRED (exp: check_failed)')
    for (const value of Object.values(bad)) expect(logged.join('\n')).not.toContain(value.slice(0, 40))
  })

  test('a token without a person is refused: a service token is a machine', async () => {
    const { ask, callers, logged } = connector()
    for (const claims of [{ email: undefined, common_name: 'abc.access' }, { email: '' }, { email: 'kim' }, { email: ['kim@example.com'] }, { email: 'kim@example.com\nadmin' }]) {
      expect((await ask({ [ASSERTION]: await token({ claims }) })).status).toBe(403)
    }
    expect(callers).toEqual([])
    expect(logged[0]).toContain('common_name')
    expect(logged[0]).not.toContain('abc.access')
  })

  test("a front door key doesn't work, and there is no sign-in of the door's own", async () => {
    const { ask, keys, app } = connector()
    const key = keys.add('claude app')
    expect((await ask({ authorization: `Bearer ${key}` })).status).toBe(401)
    for (const path of ['/oauth/register', '/oauth/token', '/oauth/authorize', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp', '/v1/me']) {
      expect((await ask({ authorization: `Bearer ${key}`, [ASSERTION]: await token() }, path)).status).toBe(404)
    }
    // the door's other port goes on with keys, and knows nothing of Access
    expect((await app.fetch(new Request('http://door.test/v1/me', { headers: { authorization: `Bearer ${key}` } }))).status).toBe(200)
    expect((await app.fetch(new Request('http://door.test/v1/me', { headers: { [ASSERTION]: await token() } }))).status).toBe(401)
  })

  test("when Access's keys can't be fetched, that is said, and nobody gets in", async () => {
    const { ask, callers, logged } = connector(async () => { throw new TypeError('no way out') })
    expect((await ask({ [ASSERTION]: await token() })).status).toBe(503)
    expect(logged.join()).toContain('no way out')
    expect(callers).toEqual([])
  })

  test('each caller has a limit', async () => {
    const { ask } = connector()
    const assertion = { [ASSERTION]: await token() }
    for (let i = 0; i < 120; i++) await ask(assertion)
    expect((await ask(assertion)).status).toBe(429)
    expect((await ask({ [ASSERTION]: await token({ claims: { email: 'lee@example.com' } }) })).status).toBe(200)
  })

  test('the keys come from the team, through the proxy', async () => {
    const jwk = { ...(await exportJWK(ours.publicKey)), kid: 'k1', alg: 'RS256' }
    const asked: { url: string; proxy?: string }[] = []
    const real = globalThis.fetch
    globalThis.fetch = (async (url: string, init: { proxy?: string }) => {
      asked.push({ url: String(url), proxy: init.proxy })
      return Response.json({ keys: [jwk] })
    }) as unknown as typeof fetch
    try {
      const access = new Access({ team: TEAM, audience: AUDIENCE, proxy: 'http://proxy:3128' }, { now: () => NOW, log: () => {} })
      const req = new Request('https://connect.test/mcp', { headers: { [ASSERTION]: await token() } })
      expect(await access.whoIs(req)).toEqual({ caller: 'kim@example.com' })
      // and are kept
      expect(await access.whoIs(req)).toEqual({ caller: 'kim@example.com' })
    } finally {
      globalThis.fetch = real
    }
    expect(asked).toEqual([{ url: `https://${TEAM}/cdn-cgi/access/certs`, proxy: 'http://proxy:3128' }])
  })

  test('settings that could not check anyone are refused at the start', () => {
    const made = (team: string, audience: string) => () => new Access({ team, audience }, { now: () => NOW, log: () => {} })
    expect(made('', AUDIENCE)).toThrow('access.team')
    expect(made('evil.example.com', AUDIENCE)).toThrow('access.team')
    expect(made(TEAM, '')).toThrow('access.audience')
  })
})
