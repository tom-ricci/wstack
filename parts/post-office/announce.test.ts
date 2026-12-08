import { describe, expect, test } from 'bun:test'
import { announce } from './announce.ts'

const WEBHOOK = 'https://discord.com/api/webhooks/123456/s3cr3t-token_x'

function fakeDiscord(answers: Array<{ status: number; body?: unknown }> = []) {
  const posts: Array<{ url: string; body: { content: string; allowed_mentions: unknown; flags: number } }> = []
  const fetcher = (async (url: URL | string, init?: RequestInit) => {
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    const answer = answers.shift() ?? { status: 200, body: { id: '1' } }
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
  }) as typeof fetch
  return { posts, fetcher }
}

describe('patch notes for people', () => {
  test('posted once, with a title, no mentions and no link previews', async () => {
    const discord = fakeDiscord()
    const notes = '- nexus #65: Patch notes (https://github.com/o/nexus/pull/65)\n- cloud-agent #35: @everyone tables'
    expect(await announce(notes, { webhook: WEBHOOK, reason: 'deploy a1b2c3d', fetcher: discord.fetcher })).toEqual({ posted: 1 })
    expect(discord.posts).toHaveLength(1)
    expect(discord.posts[0]!.url).toBe(`${WEBHOOK}?wait=true`)
    expect(discord.posts[0]!.body.content).toBe(`**What changed for the agents (deploy a1b2c3d)**\n${notes}`)
    expect(discord.posts[0]!.body.allowed_mentions).toEqual({ parse: [] })
    expect(discord.posts[0]!.body.flags).toBe(4)
  })

  test('long notes are split under Discord\'s limit, at line breaks', async () => {
    const discord = fakeDiscord()
    const notes = Array.from({ length: 60 }, (_, i) => `- nexus #${i}: ${'a change that matters '.repeat(3)}`).join('\n')
    const result = await announce(notes, { webhook: WEBHOOK, fetcher: discord.fetcher })
    expect(result.posted).toBeGreaterThan(1)
    expect(result.posted).toBe(discord.posts.length)
    for (const p of discord.posts) expect(p.body.content.length).toBeLessThanOrEqual(2000)
    expect(discord.posts.map(p => p.body.content).join('\n')).toContain('- nexus #59:')
    for (const p of discord.posts.slice(1)) expect(p.body.content.startsWith('- nexus #')).toBe(true)
  })

  test('empty notes post nothing', async () => {
    const discord = fakeDiscord()
    expect(await announce('  \n', { webhook: WEBHOOK, fetcher: discord.fetcher })).toEqual({ posted: 0 })
    expect(discord.posts).toHaveLength(0)
  })

  test('a 429 is waited out once', async () => {
    const discord = fakeDiscord([{ status: 429, body: { retry_after: 0.5 } }])
    const waited: number[] = []
    const result = await announce('- a', { webhook: WEBHOOK, fetcher: discord.fetcher, sleep: async ms => void waited.push(ms) })
    expect(result).toEqual({ posted: 1 })
    expect(waited).toEqual([500])
    expect(discord.posts).toHaveLength(2)
  })

  test('a failure comes back as an error that never shows the webhook URL', async () => {
    const refused = await announce('- a', { webhook: WEBHOOK, fetcher: fakeDiscord([{ status: 404, body: { message: 'Unknown Webhook' } }]).fetcher })
    expect(refused.posted).toBe(0)
    expect(refused.error).toContain('404')
    const thrown = await announce('- a', {
      webhook: WEBHOOK,
      fetcher: (async () => {
        throw new Error(`Unable to connect to ${WEBHOOK}?wait=true`)
      }) as unknown as typeof fetch,
    })
    expect(thrown.posted).toBe(0)
    expect(thrown.error).toContain('/webhooks/<secret>')
    expect(thrown.error).not.toContain('s3cr3t')
    expect(thrown.error).not.toContain('123456')
  })
})
