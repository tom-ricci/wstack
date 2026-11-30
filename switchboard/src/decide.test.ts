import { describe, expect, test } from 'bun:test'
import { fetchMedia, makeSelector } from './agent.ts'
import type { Config } from './config.ts'
import { decide } from './decide.ts'
import { checkedMedia, createRouter, MEDIA_LIMITS, mediaKind, remoteAsk, type RouterConfig } from './router.ts'

const b64 = (bytes: number) => Buffer.alloc(bytes).toString('base64')

describe('what is sent along to the model', () => {
  test('voice memos and images within the limits, and nothing else', () => {
    expect(mediaKind('audio/ogg; codecs=opus', 1000)).toBe('audio')
    expect(mediaKind('image/png', 1000)).toBe('image')
    expect(mediaKind('image/svg+xml', 1000)).toBeNull()
    expect(mediaKind('application/pdf', 1000)).toBeNull()
    expect(mediaKind('audio/ogg', MEDIA_LIMITS.audioBytes + 1)).toBeNull()
    expect(mediaKind('image/jpeg', MEDIA_LIMITS.imageBytes + 1)).toBeNull()
  })

  test('checked again from the bytes, whatever the sender said of them', () => {
    const media = [
      { name: 'big.png', type: 'image/png', data: b64(MEDIA_LIMITS.imageBytes + 10) },
      { name: 'doc.pdf', type: 'application/pdf', data: b64(10) },
      ...Array.from({ length: 6 }, (_, i) => ({ name: `m${i}.ogg`, type: 'audio/ogg', data: b64(10) })),
    ]
    expect(checkedMedia(media).map(m => m.name)).toEqual(['m0.ogg', 'm1.ogg', 'm2.ogg', 'm3.ogg'])
  })
})

describe('the router service', () => {
  test('answers with ids it was given only, and the transcripts', async () => {
    const answer = await decide({ port: 0, model: 'test' }, { prompt: 'who?', ids: ['agentA', 'agentB'] }, async () => ({
      text: '{"wake": ["agentB", "mallory"], "reason": "hers"}',
      transcripts: [{ name: 'memo.ogg', text: 'hello' }],
    }))
    expect(answer).toEqual({ wake: ['agentB'], reason: 'hers', transcripts: [{ name: 'memo.ogg', text: 'hello' }] })
    await expect(decide({ port: 0, model: 'test' }, { prompt: 'who?' } as never, async () => ({ text: '{}', transcripts: [] }))).rejects.toThrow()
  })

  test('the manager sends it the message and the roster, not the instructions, and checks its answer again', async () => {
    const config: RouterConfig = { port: 0, model: 'test', decide: 'http://router.test', agents: [{ id: 'agentA', name: 'Ada' }, { id: 'agentB', name: 'Bo' }] }
    let sent: Record<string, unknown> = {}
    const fetcher = (async (url: string, init: RequestInit) => {
      expect(url).toBe('http://router.test/decide')
      sent = JSON.parse(String(init.body))
      return Response.json({ wake: ['agentB', 'mallory'], reason: 'r', transcripts: [{ name: 'memo.ogg', text: 'hi' }] })
    }) as unknown as typeof fetch
    const router = createRouter(config, remoteAsk(config, fetcher), 0)
    const decision = await router.select({
      message: {
        id: 'm1', where: '#general', sender: 'Sam', senderRole: 'admin', addressed: 'nobody', text: 'look',
        media: [{ name: 'memo.ogg', type: 'audio/ogg', data: 'AAAA' }, { name: 'x.exe', type: 'application/octet-stream', data: 'AAAA' }],
      },
      recent: [], agent: { id: 'agentA', state: 'idle', open: 0 },
    })
    expect(Object.keys(sent).sort()).toEqual(['ids', 'media', 'prompt'])
    expect(sent.ids).toEqual(['agentA', 'agentB'])
    expect((sent.media as { name: string }[]).map(m => m.name)).toEqual(['memo.ogg'])
    expect(decision.wake).toEqual(['agentB'])
    expect(decision.transcripts).toEqual([{ name: 'memo.ogg', text: 'hi' }])
  })

  test('when it cannot be reached, everyone is woken, as without a router', async () => {
    const config: RouterConfig = { port: 0, model: 'test', decide: 'http://router.test', agents: [{ id: 'agentA', name: 'Ada' }, { id: 'agentB', name: 'Bo' }] }
    const router = createRouter(config, remoteAsk(config, (async () => new Response('no', { status: 502 })) as unknown as typeof fetch), 0)
    const decision = await router.select({ message: { id: 'm1', where: '#g', sender: 'Sam', senderRole: 'admin', addressed: 'nobody', text: 'x' }, recent: [], agent: { id: 'agentA', state: 'idle', open: 0 } })
    expect(decision).toMatchObject({ wake: ['agentA', 'agentB'], by: 'fallback' })
  })
})

describe('an agent asking the router about a message with files', () => {
  const files: Record<string, Response> = {}
  const fetcher = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/select')) return Response.json({ wake: ['agentA'], sent: JSON.parse(String(init!.body)) })
    return files[url]?.clone() ?? new Response('gone', { status: 404 })
  }) as unknown as typeof fetch

  test('fetches its voice memos and images and sends them; where the files are stays with it', async () => {
    files['https://cdn.test/memo'] = new Response(new Uint8Array(100))
    files['https://cdn.test/pic'] = new Response(new Uint8Array(200))
    files['https://cdn.test/lie'] = new Response(new Uint8Array(MEDIA_LIMITS.imageBytes + 1))
    const attachments = [
      { name: 'memo.ogg', type: 'audio/ogg', size: 100, url: 'https://cdn.test/memo' },
      { name: 'pic.png', type: 'image/png', size: 200, url: 'https://cdn.test/pic' },
      { name: 'notes.pdf', type: 'application/pdf', size: 10, url: 'https://cdn.test/pdf' },
      // says it is small, is not
      { name: 'lie.png', type: 'image/png', size: 10, url: 'https://cdn.test/lie' },
      { name: 'gone.png', type: 'image/png', size: 10, url: 'https://cdn.test/gone' },
    ]
    expect((await fetchMedia(attachments, fetcher)).map(m => m.name)).toEqual(['memo.ogg', 'pic.png'])

    let sent: { message: { attachments: Record<string, unknown>[]; media: { name: string; data: string }[] } } | undefined
    const select = makeSelector({ router: 'http://manager.test' } as Config, () => {}, (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/select')) sent = JSON.parse(String(init!.body))
      return fetcher(url, init)
    }) as unknown as typeof fetch)!
    await select({ message: { id: 'm1', where: '#g', sender: 'Sam', senderRole: 'admin', addressed: 'nobody', text: '', attachments }, recent: [], agent: { id: 'agentA', state: 'idle', open: 0 } })
    expect(sent!.message.attachments.every(a => !('url' in a))).toBe(true)
    expect(sent!.message.attachments.map(a => a.name)).toEqual(attachments.map(a => a.name))
    expect(sent!.message.media.map(m => m.name)).toEqual(['memo.ogg', 'pic.png'])
    expect(Buffer.from(sent!.message.media[1]!.data, 'base64').length).toBe(200)
  })
})
