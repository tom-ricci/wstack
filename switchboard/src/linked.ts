/**
 * The agent's side of the post office (postoffice.ts): what host.ts runs with config.postOffice
 * set. The harness lives in the post office; here there is only the link to it, and what has to
 * happen on this machine because the session does:
 *
 * - deliveries are handed to the session, each once: the last one handed over is remembered, and
 *   a delivery sent again after a reconnect is acknowledged and dropped
 * - tool calls go to the post office, except that a reply's files are read here (they are on this
 *   disk, so they go along as bytes) and a download is fetched here (the post office says where
 *   from), into this agent's inbox
 * - the session's state (session-host.ts writes it) is copied to the post office, which decides
 *   from it when to hand over the next message
 */

import { mkdirSync, readFileSync } from 'fs'
import { basename, join } from 'path'
import type { Orders } from './agent.ts'
import type { Config } from './config.ts'
import { checkSendable } from './core.ts'
import { saveTo } from './download.ts'
import { LinkClient } from './link.ts'
import type { Delivery } from './postoffice.ts'
import { SESSION_FACTS } from './postoffice.ts'
import type { Facts } from './session-host.ts'
import type { Store } from './store.ts'
import type { Attachment, Notification, PermissionRequest } from './types.ts'

export type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> }
export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

/** Where the harness runs, as the host sees it: here (host.ts localSide) or in the post office. */
export interface Side {
  /** Where the session host keeps its facts. */
  facts: Facts
  me(): { id: string; name: string }
  instructions(): string
  tools(): ToolDef[]
  call(name: string, args: Record<string, unknown> | undefined): Promise<ToolResult>
  markRead(messageId: string): void
  askPermission(request: PermissionRequest): Promise<void>
  stopGate(alreadyBlocked: boolean): Promise<{ decision: 'block'; reason: string } | Record<string, never>>
  announceFreshStart(marker: string): Promise<void>
  park(): Promise<void>
  /** Ready to run the session: connected, and (behind a post office) told its tools. */
  start(): Promise<void>
  stop(): Promise<void>
}

/** What the post office asks of this process. */
export type Callbacks = {
  deliver(notification: Notification): boolean
  say(from: string, text: string): boolean
  interrupt(): Promise<void>
  permissionAnswer(requestId: string, allow: boolean): void
  startAfresh(reason: string): void
}

type Hello = { agent: string; bot: { id: string; name: string }; tools: ToolDef[]; instructions: string }

/** Files bigger than this together are refused here rather than sent over the link (Discord takes 25 MB a file anyway). */
const MAX_UPLOAD = 100 * 1024 * 1024

export function linkedSide(config: Config, store: Store, log: (line: string) => void, cb: Callbacks): Side {
  let hello: Hello | null = null
  let signedIn: (() => void) | null = null
  const firstHello = new Promise<void>(resolve => (signedIn = resolve))

  const link: LinkClient = new LinkClient(
    config.postOffice!,
    config.linkToken!,
    log,
    async () => {
      hello = await link.call<Hello>('hello')
      log(`signed in to the post office as ${hello.agent} (${hello.bot.name})`)
      // what the session was doing, for the harness there (it may have restarted meanwhile)
      for (const key of SESSION_FACTS) {
        const value = store.getFact(key)
        if (value !== null) link.emit('fact', { key, value })
      }
      signedIn?.()
    },
    () => log('the link to the post office is down; opening it again'),
  )

  // each delivery once, in order: the post office sends again what was not acknowledged
  link.onDeliver = (seq, data) => {
    const last = Number(store.getFact('link_seq') ?? 0)
    if (seq <= last) return link.ack(seq)
    const d = data as Delivery
    const handed = 'notification' in d ? cb.deliver(d.notification) : cb.say(d.say.from, d.say.text)
    // parked: not acknowledged, so it comes again after the restart
    if (!handed) return
    store.setFact('link_seq', String(seq))
    link.ack(seq)
  }
  link.handle('interrupt', () => cb.interrupt())
  link.handle('start-afresh', ({ reason }: { reason: string }) => cb.startAfresh(reason))
  link.on('permission-answer', ({ requestId, allow }: { requestId: string; allow: boolean }) => cb.permissionAnswer(requestId, allow))

  const facts: Facts = {
    getFact: key => store.getFact(key),
    setFact: (key, value) => {
      store.setFact(key, value)
      if ((SESSION_FACTS as readonly string[]).includes(key)) link.emit('fact', { key, value })
    },
  }

  /** A reply's files: checked here (this is where the agent's secrets are), then sent as bytes. */
  function filesOf(args: Record<string, unknown> | undefined): { name: string; data: string }[] {
    const paths = (args?.files as string[] | undefined) ?? []
    let total = 0
    return paths.map(path => {
      checkSendable(path, config)
      const data = readFileSync(path)
      total += data.length
      if (total > MAX_UPLOAD) throw new Error(`files too big to send together (over ${MAX_UPLOAD / 1024 / 1024} MB)`)
      return { name: basename(path), data: data.toString('base64') }
    })
  }

  async function download(args: Record<string, unknown> | undefined): Promise<string> {
    const chatId = String(args?.chat_id ?? '')
    const messageId = String(args?.message_id ?? '')
    const attachments = await link.call<Attachment[]>('attachments', { chatId, messageId })
    const dir = join(config.stateDir, 'inbox')
    mkdirSync(dir, { recursive: true })
    const paths: string[] = []
    for (const a of attachments) {
      const ext = (a.name.includes('.') ? a.name.slice(a.name.lastIndexOf('.') + 1) : 'bin').replace(/[^a-zA-Z0-9]/g, '') || 'bin'
      const path = join(dir, `${Date.now()}-${a.id}.${ext}`)
      await saveTo(a.url, path, a.size).catch(e => {
        throw new Error(`couldn't download ${a.name}: ${e instanceof Error ? e.message : e}`)
      })
      paths.push(path)
    }
    return paths.length === 0 ? 'message has no attachments' : `downloaded ${paths.length} attachment(s):\n${paths.map(p => '  ' + p).join('\n')}`
  }

  const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })

  return {
    facts,
    me: () => hello?.bot ?? { id: '', name: '' },
    instructions: () => hello?.instructions ?? '',
    tools: () => hello?.tools ?? [],
    async call(name, args) {
      try {
        if (name === 'download_attachment') return text(await download(args))
        const files = name === 'reply' ? filesOf(args) : []
        return await link.call<ToolResult>('tool', { name, args, ...(files.length ? { files } : {}) })
      } catch (e) {
        return text(`${name} failed: ${e instanceof Error ? e.message : String(e)}`, true)
      }
    },
    markRead: messageId => void link.call('read', { messageId }).catch(e => log(`read: ${e}`)),
    askPermission: request => link.call('ask-permission', { request }).then(() => {}),
    stopGate: alreadyBlocked => link.call('stop-gate', { alreadyBlocked }),
    announceFreshStart: marker => link.call('fresh-start', { marker }).then(() => {}),
    park: () => link.call('park').then(() => {}),
    async start() {
      link.start()
      await firstHello
    },
    async stop() {
      link.stop()
    },
  }
}

export type { Orders }
