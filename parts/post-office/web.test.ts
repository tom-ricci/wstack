import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { refusal, Web } from './web.ts'

describe('which URLs may go to context.dev', () => {
  test('public pages may', () => {
    for (const url of ['https://example.com/', 'http://example.com/a?page=2&q=nix', 'https://8.8.8.8/x', 'https://[2606:4700::1111]/', 'https://docs.context.dev/scrape#formats'])
      expect(refusal(url)).toBeNull()
  })

  test('private addresses, names that only resolve inside a network, and odd schemes may not', () => {
    const refused = [
      'http://localhost:8765/status',
      'http://127.0.0.1/',
      'http://10.1.2.3/',
      'http://172.20.0.1/',
      'http://192.168.1.1/',
      'http://100.96.0.14:8780/', // the mesh (CGNAT range)
      'http://169.254.169.254/latest/meta-data', // a cloud's metadata service
      'http://[::1]/',
      'http://[fd00::1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://manager/',
      'http://manager.wstack.svc:8765/',
      'http://router.wstack.svc.cluster.local/',
      'https://roxie.tail1234.ts.net/',
      'http://printer.local/',
      'file:///etc/passwd',
      'ftp://example.com/',
      'not a url',
    ]
    for (const url of refused) expect(refusal(url), url).not.toBeNull()
  })

  test('a URL that looks like it carries a credential may not', () => {
    for (const url of [
      'https://user:pw@example.com/',
      'https://example.com/?token=abc',
      'https://example.com/?api_key=abc',
      'https://bucket.s3.amazonaws.com/f?X-Amz-Signature=abc',
      'https://example.com/callback?code=abc',
      'https://example.com/#access_token=abc',
    ])
      expect(refusal(url), url).not.toBeNull()
  })

  test("the office's own blocked hosts, with their subdomains", () => {
    expect(refusal('https://intranet.example.com/', ['example.com'])).toContain('blocked')
    expect(refusal('https://example.com/', ['example.com'])).toContain('blocked')
    expect(refusal('https://notexample.com/', ['example.com'])).toBeNull()
  })
})

// context.dev, faked: answers each scrape with the page it is given, and writes down what it was sent
function office(opts: { perAgentDaily?: number; monthly?: number; concurrency?: number; answer?: (body: any) => Response | Promise<Response> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'web-'))
  const keyFile = join(dir, 'key')
  writeFileSync(keyFile, 'ctxt_secret_test\n')
  const sent: { url: string; auth: string | null; body: any }[] = []
  let clock = Date.UTC(2026, 11, 13, 12)
  const web = new Web({
    db: join(dir, 'web.sqlite'),
    keyFile,
    api: 'https://api.context.test',
    ...(opts.perAgentDaily !== undefined ? { perAgentDaily: opts.perAgentDaily } : {}),
    ...(opts.monthly !== undefined ? { monthly: opts.monthly } : {}),
    ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
    now: () => clock,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      sent.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), body })
      if (opts.answer) return opts.answer(body)
      return Response.json(scraped(`# ${body.url}\n\nThe page.`, 1, body.formats.screenshot))
    }) as typeof fetch,
  })
  return { web, sent, keyFile, tick: (ms: number) => (clock += ms) }
}

// a successful scrape's answer, in context.dev's shape
const output = (data: unknown) => (data === undefined ? { requested: false, success: null, data: null } : { requested: true, success: true, data })
const scraped = (markdown: string, credits = 1, screenshot = false) => ({
  url: 'https://example.com/',
  html: output(undefined),
  markdown: output(markdown),
  screenshot: output(screenshot ? 'data:image/png;base64,iVBORw0KGgo=' : undefined),
  metadata: { title: 'A page' },
  cache_metadata: { status: 'miss', age_ms: 0 },
  key_metadata: { credits_consumed: credits, credits_remaining: 999 },
  request_id: 'r1',
})

describe('reading a page', () => {
  test("asks context.dev for the page's markdown with the office's key, and answers it", async () => {
    const { web, sent } = office()
    const page = await web.read('ada', 'https://example.com/a')
    expect(page).toEqual({ url: 'https://example.com/a', title: 'A page', markdown: '# https://example.com/a\n\nThe page.', credits: 1, cached: false })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe('https://api.context.test/v1/web/scrape')
    expect(sent[0]!.auth).toBe('Bearer ctxt_secret_test')
    expect(sent[0]!.body).toMatchObject({ url: 'https://example.com/a', formats: { markdown: true }, maxAgeMs: 3_600_000 })
    expect(sent[0]!.body.formats.screenshot).toBeUndefined()
  })

  test('a screenshot, and a wait for a slow page (at most 30 s)', async () => {
    const { web, sent } = office()
    const page = await web.read('ada', 'https://example.com/', { screenshot: true, waitMs: 90_000 })
    expect(page.screenshot).toBe('iVBORw0KGgo=')
    expect(page.credits).toBe(1)
    expect(sent[0]!.body.formats.screenshot).toBeTruthy()
    expect(sent[0]!.body.sharedParams.waitFor).toBe(30_000)
  })

  test('a refused URL never reaches context.dev', async () => {
    const { web, sent } = office()
    await expect(web.read('ada', 'http://10.0.0.1/')).rejects.toThrow('private address')
    expect(sent).toHaveLength(0)
  })

  test('the same page within an hour comes from the cache, for no credit; after an hour it is read again', async () => {
    const { web, sent, tick } = office()
    await web.read('ada', 'https://example.com/a')
    const again = await web.read('bo', 'https://example.com/a')
    expect(again.cached).toBe(true)
    expect(again.credits).toBe(0)
    expect(sent).toHaveLength(1)
    expect(web.usage('bo').agentToday).toBe(0)
    tick(61 * 60_000)
    expect((await web.read('bo', 'https://example.com/a')).cached).toBe(false)
    expect(sent).toHaveLength(2)
  })

  test("each agent's daily cap, from midnight UTC, and the office's monthly one", async () => {
    const { web, tick } = office({ perAgentDaily: 2, monthly: 3 })
    await web.read('ada', 'https://example.com/1')
    await web.read('ada', 'https://example.com/2')
    await expect(web.read('ada', 'https://example.com/3')).rejects.toThrow('2 of your 2 web_read credits today')
    expect(web.usage('ada')).toEqual({ agentToday: 2, perAgentDaily: 2, officeMonth: 2, monthly: 3 })
    await web.read('bo', 'https://example.com/4')
    await expect(web.read('bo', 'https://example.com/5')).rejects.toThrow('the office has used 3 of its 3')
    // the next day: ada's cap is back, the office's month is still spent
    tick(24 * 60 * 60_000)
    expect(web.usage('ada').agentToday).toBe(0)
    await expect(web.read('ada', 'https://example.com/6')).rejects.toThrow('the office has used 3 of its 3')
  })

  test('a page context.dev could not read: said why, charged what it charged, not cached', async () => {
    let fail = true
    const { web, sent } = office({
      answer: body =>
        fail
          ? Response.json({ markdown: { requested: true, success: false, data: null, error_code: 'WEBSITE_BLOCKED', message: 'blocked' }, metadata: {}, request_id: 'r1' })
          : Response.json(scraped(`# ${body.url}`)),
    })
    await expect(web.read('ada', 'https://example.com/')).rejects.toThrow('WEBSITE_BLOCKED')
    expect(web.usage('ada').agentToday).toBe(0)
    fail = false
    expect((await web.read('ada', 'https://example.com/')).cached).toBe(false)
    expect(sent).toHaveLength(2)
  })

  test("a page that isn't there costs its base credit", async () => {
    const { web } = office({ answer: () => Response.json({ markdown: { requested: true, success: false, data: null, error_code: 'NOT_FOUND', message: '404' }, request_id: 'r1' }) })
    await expect(web.read('ada', 'https://example.com/gone')).rejects.toThrow('NOT_FOUND')
    expect(web.usage('ada').agentToday).toBe(1)
  })

  test('a refused request (a bad key, a rate limit) says what context.dev said', async () => {
    const { web } = office({ answer: () => Response.json({ error_code: 'UNAUTHORIZED', message: 'Invalid API key', request_id: 'r1' }, { status: 401 }) })
    await expect(web.read('ada', 'https://example.com/')).rejects.toThrow('context.dev refused: UNAUTHORIZED: Invalid API key')
    const listed = office({ answer: () => Response.json({ error_code: 'INPUT_VALIDATION_ERROR', message: [{ code: 'invalid_type', path: ['url'], message: 'expected string' }], request_id: 'r1' }, { status: 400 }) })
    await expect(listed.web.read('ada', 'https://example.com/')).rejects.toThrow('INPUT_VALIDATION_ERROR: expected string')
    const spent = office({ answer: () => Response.json({ error_code: 'USAGE_EXCEEDED', message: 'out', request_id: 'r1' }, { status: 402 }) })
    await expect(spent.web.read('ada', 'https://example.com/')).rejects.toThrow('out of credits; tell an admin')
  })

  test('the key is read on each call, so a new one needs no restart', async () => {
    const { web, sent, keyFile } = office()
    await web.read('ada', 'https://example.com/1')
    writeFileSync(keyFile, 'ctxt_secret_new')
    await web.read('ada', 'https://example.com/2')
    expect(sent.map(s => s.auth)).toEqual(['Bearer ctxt_secret_test', 'Bearer ctxt_secret_new'])
  })

  test("no more requests at once than the plan's concurrency", async () => {
    let running = 0
    let most = 0
    const { web } = office({
      concurrency: 2,
      answer: async body => {
        most = Math.max(most, ++running)
        await Bun.sleep(5)
        running--
        return Response.json(scraped(`# ${body.url}`))
      },
    })
    await Promise.all([1, 2, 3, 4, 5].map(n => web.read('ada', `https://example.com/${n}`)))
    expect(most).toBe(2)
  })
})
