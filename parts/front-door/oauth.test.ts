import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApp } from './frontdoor.ts'
import { Keys } from './keys.ts'

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback'
const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const VERIFIER = 'v'.repeat(43)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')

const open: { stop(force?: boolean): unknown }[] = []
afterEach(() => { for (const s of open.splice(0)) s.stop(true) })

/** The connector on a real port, and its parts of the flow as an app and a browser make them. */
function connector() {
  const keys = new Keys(join(mkdtempSync(join(tmpdir(), 'oauth-')), 'keys.sqlite'))
  let clock = Date.now()
  let app: ReturnType<typeof createApp>
  const server = Bun.serve({ port: 0, fetch: req => app.connect(req) })
  open.push(server)
  const at = `http://localhost:${server.port}`
  const postOffice = (async () => Response.json({ agents: [{ id: 'ada', name: 'Ada' }] })) as unknown as typeof fetch
  app = createApp({ db: '', publicUrl: 'http://door.test', connector: { publicUrl: at } }, { keys, now: () => clock, log: () => {}, postOffice: { url: 'http://po', token: 't', fetch: postOffice } })

  const register = async (redirect: string, name = 'Claude') => {
    const r = await fetch(`${at}/oauth/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: [redirect], client_name: name }) })
    return { status: r.status, body: (await r.json()) as any }
  }
  const signInUrl = (client: string, redirect: string, more: Record<string, string> = {}) =>
    `${at}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: redirect, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'st', resource: `${at}/mcp`, ...more })}`
  const paste = (url: string, key: string) => fetch(url, { method: 'POST', body: new URLSearchParams({ key }), redirect: 'manual' })
  const token = async (form: Record<string, string>) => {
    const r = await fetch(`${at}/oauth/token`, { method: 'POST', body: new URLSearchParams(form) })
    return { status: r.status, body: (await r.json()) as any }
  }
  const signIn = async (key: string, redirect = CLAUDE) => {
    const client = (await register(redirect)).body.client_id as string
    const code = new URL((await paste(signInUrl(client, redirect), key)).headers.get('location')!).searchParams.get('code')!
    return { client, code, ...(await token({ grant_type: 'authorization_code', code, client_id: client, redirect_uri: redirect, code_verifier: VERIFIER })) }
  }
  const mcp = (bearer: string) => fetch(`${at}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  return { at, keys, register, signInUrl, paste, token, signIn, mcp, tick: (ms: number) => (clock += ms) }
}

describe('signing in to the connector', () => {
  test('an MCP client finds the way in by itself, and its person only pastes a key', async () => {
    const { at, keys, paste } = connector()
    const key = keys.add('laptop app')
    const kept: { client?: any; tokens?: any; verifier?: string; url?: URL } = {}
    const provider: OAuthClientProvider = {
      redirectUrl: 'http://localhost:3118/callback',
      clientMetadata: { redirect_uris: ['http://localhost:3118/callback'], client_name: 'An MCP client' },
      clientInformation: () => kept.client,
      saveClientInformation: c => void (kept.client = c),
      tokens: () => kept.tokens,
      saveTokens: t => void (kept.tokens = t),
      redirectToAuthorization: url => void (kept.url = url),
      saveCodeVerifier: v => void (kept.verifier = v),
      codeVerifier: () => kept.verifier!,
    }
    const transport = new StreamableHTTPClientTransport(new URL(`${at}/mcp`), { authProvider: provider })
    await expect(new Client({ name: 'x', version: '1' }).connect(transport)).rejects.toBeInstanceOf(UnauthorizedError)

    const shown = await fetch(kept.url!)
    expect(shown.status).toBe(200)
    expect(await shown.text()).toContain('Connect An MCP client to your agents')
    const back = new URL((await paste(kept.url!.href, key)).headers.get('location')!)
    expect(back.origin + back.pathname).toBe('http://localhost:3118/callback')
    expect(back.searchParams.get('iss')).toBe(at)
    await transport.finishAuth(back.searchParams.get('code')!)

    const client = new Client({ name: 'x', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${at}/mcp`), { authProvider: provider }))
    expect((await client.callTool({ name: 'list_agents', arguments: {} })).content).toEqual([{ type: 'text', text: 'Ada' }])
  })

  test('the metadata says what Claude and ChatGPT look for', async () => {
    const { at } = connector()
    const challenge = (await fetch(`${at}/mcp`, { method: 'POST' })).headers.get('www-authenticate')!
    const resource = (await (await fetch(/resource_metadata="([^"]+)"/.exec(challenge)![1]!)).json()) as any
    expect(resource).toMatchObject({ resource: `${at}/mcp`, authorization_servers: [at] })
    const server = (await (await fetch(`${at}/.well-known/oauth-authorization-server`)).json()) as any
    expect(server).toMatchObject({
      issuer: at,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      authorization_response_iss_parameter_supported: true,
    })
    for (const end of ['authorization', 'token', 'registration']) expect(server[`${end}_endpoint`]).toStartWith(`${at}/oauth/`)
  })

  test('only Claude, ChatGPT and apps on the own computer can have someone sent back to them', async () => {
    const { register, signInUrl, paste, keys } = connector()
    for (const good of [CLAUDE, CHATGPT, 'https://chatgpt.com/connector/oauth/Ab_1-2', 'http://127.0.0.1:5000/cb', 'http://localhost/callback']) {
      expect((await register(good)).status).toBe(201)
    }
    for (const bad of [
      'https://evil.test/cb', `${CLAUDE}/x`, `${CLAUDE}?x=1`, 'https://claude.ai.evil.test/api/mcp/auth_callback', 'https://chatgpt.com/connector/oauth/../../evil',
      'http://claude.ai/api/mcp/auth_callback', 'http://localhost.evil.test/cb', 'http://localhost:80@evil.test/cb', 'javascript:alert(1)', '',
    ]) {
      expect((await register(bad)).body.error).toBe('invalid_redirect_uri')
    }
    // the page sends nobody to an address the app didn't register, nor takes an id made up or changed
    const key = keys.add('app')
    const { client_id } = (await register(CLAUDE)).body
    const [body, mac] = client_id.split('.')
    const forged = Buffer.from(JSON.stringify({ name: 'x', redirects: [CHATGPT] })).toString('base64url')
    for (const [client, redirect] of [[client_id, CHATGPT], [`${forged}.${mac}`, CHATGPT], [body, CLAUDE], [`${body}.`, CLAUDE], ['', CLAUDE]] as const) {
      const r = await paste(signInUrl(client, redirect), key)
      expect(r.status).toBe(400)
      expect(r.headers.get('location')).toBeNull()
    }
    // a computer's app may come back on another port than it registered
    const local = (await register('http://localhost/callback')).body.client_id
    expect((await paste(signInUrl(local, 'http://localhost:4567/callback'), key)).headers.get('location')).toStartWith('http://localhost:4567/callback?code=')
    expect((await paste(signInUrl(local, 'http://localhost:4567/other'), key)).status).toBe(400)
  })

  test('the page: where it goes back to, nothing of the app runs in it, and a wrong key gets nowhere', async () => {
    const { register, signInUrl, paste, keys } = connector()
    const { client_id } = (await register(CLAUDE, '<script>alert(1)</script> Claude')).body
    const r = await fetch(signInUrl(client_id, CLAUDE))
    const html = await r.text()
    expect(html).not.toContain('<script')
    expect(html).toContain('<strong>claude.ai</strong>')
    expect(r.headers.get('content-security-policy')).toContain("form-action 'self' https://claude.ai;")
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    for (const wrong of ['', 'sbk_nope', `sbk_${'a'.repeat(40)}`, keys.add('maple', 'computer')]) {
      const r = await paste(signInUrl(client_id, CLAUDE), wrong)
      expect(r.status).toBe(403)
      expect(r.headers.get('location')).toBeNull()
      expect(await r.text()).toContain('That key doesn’t work')
    }
    // no PKCE, or a token for somewhere else: the app is told
    const key = keys.add('app')
    const error = async (more: Record<string, string>) => new URL((await paste(signInUrl(client_id, CLAUDE, more), key)).headers.get('location')!).searchParams.get('error')
    expect(await error({ code_challenge_method: 'plain' })).toBe('invalid_request')
    expect(await error({ resource: 'https://other.test/mcp' })).toBe('invalid_target')
    expect(await error({ response_type: 'token' })).toBe('unsupported_response_type')
  })

  test('a code works once, for its app, its address and its verifier, and not for long', async () => {
    const { keys, register, signInUrl, paste, token, signIn, tick } = connector()
    const key = keys.add('app')
    const done = await signIn(key)
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600 })
    const again = { grant_type: 'authorization_code', code: done.code, client_id: done.client, redirect_uri: CLAUDE, code_verifier: VERIFIER }
    expect((await token(again)).body.error).toBe('invalid_grant')

    const other = (await register(CLAUDE, 'Other')).body.client_id
    for (const change of [{ code_verifier: 'w'.repeat(43) }, { redirect_uri: CHATGPT }, { client_id: other }, {}]) {
      const code = new URL((await paste(signInUrl(done.client, CLAUDE), key)).headers.get('location')!).searchParams.get('code')!
      if (!Object.keys(change).length) tick(6 * 60_000)
      expect((await token({ ...again, code, ...change })).body.error).toBe('invalid_grant')
    }
  })

  test('tokens: an hour each, a new pair on refresh, and a stolen old one signs the app out', async () => {
    const { keys, token, signIn, mcp, tick } = connector()
    const { client, body: first } = await signIn(keys.add('app'))
    const refresh = (t: string, as = client) => token({ grant_type: 'refresh_token', refresh_token: t, client_id: as })
    expect((await mcp(first.access_token)).status).toBe(200)
    // neither kind does what the other does
    expect((await mcp(first.refresh_token)).status).toBe(401)
    expect((await refresh(first.access_token)).body.error).toBe('invalid_grant')
    expect((await refresh(first.refresh_token, 'someone else')).body.error).toBe('invalid_grant')

    tick(61 * 60_000)
    const late = await mcp(first.access_token)
    expect(late.status).toBe(401)
    expect(late.headers.get('www-authenticate')).toContain('error="invalid_token"')
    const second = (await refresh(first.refresh_token)).body
    expect((await mcp(second.access_token)).status).toBe(200)
    // the answer got lost, so the app asks once more: fine, and both new ones work
    const third = (await refresh(first.refresh_token)).body
    expect((await mcp(third.access_token)).status).toBe(200)
    expect((await refresh(second.refresh_token)).status).toBe(200)

    tick(10 * 60_000)
    expect((await refresh(first.refresh_token)).body.error).toBe('invalid_grant')
    expect((await mcp(third.access_token)).status).toBe(401)
    expect((await refresh(third.refresh_token)).body.error).toBe('invalid_grant')
  })

  test('unused for 90 days it is over, and revoking the key ends it at once', async () => {
    const { keys, token, signIn, mcp, tick } = connector()
    const a = await signIn(keys.add('one'))
    const b = await signIn(keys.add('two'), CHATGPT)
    keys.revoke('one')
    expect((await mcp(a.body.access_token)).status).toBe(401)
    expect((await token({ grant_type: 'refresh_token', refresh_token: a.body.refresh_token, client_id: a.client })).body.error).toBe('invalid_grant')
    expect((await mcp(b.body.access_token)).status).toBe(200)
    tick(91 * 24 * 3_600_000)
    expect((await token({ grant_type: 'refresh_token', refresh_token: b.body.refresh_token, client_id: b.client })).body.error).toBe('invalid_grant')
  })

  test('nothing is kept for someone without a key', async () => {
    const { keys, register, signInUrl, paste } = connector()
    const { client_id } = (await register(CLAUDE)).body
    await paste(signInUrl(client_id, CLAUDE), 'sbk_nope')
    expect(keys.db.query('SELECT COUNT(*) AS n FROM connector_tokens').get()).toEqual({ n: 0 })
  })
})
