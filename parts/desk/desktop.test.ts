import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Desktop } from './desktop.ts'

const TOKEN = 'a'.repeat(64)

/** screen-relay's answers, and what it was asked. */
function relay(answer: () => Response = () => Response.json({ id: 'g1', token: 'f'.repeat(64), expires_in: 3600, scope: 'control', connections: 1 })) {
  const asked: string[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    asked.push(`${init.method} ${url} ${new Headers(init.headers).get('authorization') ?? 'no token'}`)
    return answer()
  }) as unknown as typeof fetch
  return { asked, fetcher }
}

function env(token = TOKEN) {
  const file = join(mkdtempSync(join(tmpdir(), 'desktop-')), 'token')
  writeFileSync(file, token + '\n')
  return { SCREEN_RELAY_URL: 'http://127.0.0.1:8792', SCREEN_RELAY_TOKEN_FILE: file, WSTACK_DESKTOP_URL: 'https://desktop-ada.example.com/' }
}

describe("the agent's desktop, from its desk", () => {
  test('a link is a grant for one connection and an hour, never the token that opens everything', async () => {
    const { asked, fetcher } = relay()
    const link = await new Desktop(env(), fetcher).link()
    expect(asked).toEqual([`POST http://127.0.0.1:8792/grants/control?ttl=3600&connections=1 Bearer ${TOKEN}`])
    expect(link.url).toBe(`https://desktop-ada.example.com/#token=${'f'.repeat(64)}&scope=control`)
    expect(link.url).not.toContain(TOKEN)
    expect(Math.abs(link.expiresAt - Date.now() - 3600_000)).toBeLessThan(5000)
  })

  test('a picture of the screen, with the token when there is one', async () => {
    const shot = relay(() => new Response(new Uint8Array([1, 2, 3])))
    expect(await new Desktop({ SCREEN_RELAY_URL: 'http://127.0.0.1:8792' }, shot.fetcher).screenshot()).toEqual({ name: 'desktop.png', data: 'AQID' })
    await new Desktop(env(), shot.fetcher).screenshot()
    expect(shot.asked).toEqual(['GET http://127.0.0.1:8792/screenshot.png no token', `GET http://127.0.0.1:8792/screenshot.png Bearer ${TOKEN}`])
  })

  test('why there is none: no desktop, no way in, not up yet, refused', async () => {
    const { fetcher } = relay()
    expect(new Desktop({}, fetcher).link()).rejects.toThrow('no desktop')
    expect(new Desktop({}, fetcher).screenshot()).rejects.toThrow('no desktop')
    expect(new Desktop({ SCREEN_RELAY_URL: 'http://127.0.0.1:8792' }, fetcher).link()).rejects.toThrow('desktop.publicUrl')
    expect(new Desktop({ ...env(), SCREEN_RELAY_TOKEN_FILE: '/nowhere/token' }, fetcher).link()).rejects.toThrow('may be starting')
    expect(new Desktop(env(), relay(() => new Response('grant_limit', { status: 503 })).fetcher).link()).rejects.toThrow('503 grant_limit')
  })
})
