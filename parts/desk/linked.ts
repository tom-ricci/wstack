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
 * - what an admin asks of this machine through the office: its signing key, a sign-in (admin.ts)
 */

import { readFileSync } from 'fs'
import { basename, join } from 'path'
import { insist, type Orders } from '@wstack/post-office/agent.ts'
import { answerAdmins } from './admin.ts'
import { checkSendable, type Config } from '@wstack/common/config.ts'
import { downloaded, saveAll } from '@wstack/common/download.ts'
import { LinkClient } from '@wstack/common/link.ts'
import type { Delivery } from '@wstack/post-office/postoffice.ts'
import type { Facts } from './session-host.ts'
import type { Store } from '@wstack/common/store.ts'
import { localPart } from '@wstack/post-office/tools.ts'
import type { Attachment, Notification, PermissionRequest, SessionState, ToolDef, ToolResult, Upload } from '@wstack/common/types.ts'

/** The harness, as the host sees it: in the post office, over the link. */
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
  /**
   * A deploy's orders for this agent, as they come (behind a post office, also those standing when
   * it signs in). What comes back says this agent has handed off and parked; null when there is
   * no manager to hear it.
   */
  orders(onOrders: (orders: Orders) => void): ((id: string, written: boolean) => Promise<void>) | null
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

type Hello = { agent: string; bot: { id: string; name: string }; tools: ToolDef[]; instructions: string; orders?: Orders | null }

/** Files bigger than this together are refused here rather than sent over the link (Discord takes 25 MB a file anyway). */
const MAX_UPLOAD = 100 * 1024 * 1024

export function linkedSide(config: Config, store: Store, log: (line: string) => void, cb: Callbacks): Side {
  let hello: Hello | null = null
  let signedIn: (() => void) | null = null
  const firstHello = new Promise<void>(resolve => (signedIn = resolve))

  /** Who takes a deploy's orders, once the host is ready for them. */
  let onOrders: ((orders: Orders) => void) | null = null
  /** Parked for a deploy: the session has ended, and this process waits for the restart. */
  let parked = false
  /** The session's state, from what the session host recorded (session-host.ts) and whether this process is parked. */
  const state = (): SessionState => {
    const number = (key: string) => (store.getFact(key) === null ? undefined : Number(store.getFact(key)))
    let session: SessionState['session']
    try {
      const s = JSON.parse(store.getFact('session') ?? 'null') as { state: 'working' | 'idle' | 'failed'; at: number; error?: string } | null
      if (s) session = { state: s.state, at: s.at, ...(s.error ? { error: s.error } : {}) }
    } catch {}
    return { ...(session ? { session } : {}), failedTurnStart: number('failed_turn_start'), alive: number('alive'), limitedUntil: number('limited_until'), parked }
  }
  let told = ''
  /** Tells the post office the session's state, if it differs from what it was last told. */
  const tell = () => {
    const now = JSON.stringify(state())
    if (now !== told && link.emit('session', JSON.parse(now))) told = now
  }

  const link: LinkClient = new LinkClient(
    config.postOffice!,
    config.linkToken!,
    log,
    async () => {
      // signing in says what the session is doing: the post office may have restarted meanwhile,
      // and it hands nothing over before it knows
      const now = state()
      hello = await link.call<Hello>('hello', now)
      told = JSON.stringify(now)
      log(`signed in to the post office as ${hello.agent} (${hello.bot.name})`)
      // signing in also says what deploy orders stand for this agent
      if (hello.orders) onOrders?.(hello.orders)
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
  link.on('orders', (orders: Orders) => onOrders?.(orders))
  link.handle('interrupt', () => cb.interrupt())
  link.handle('start-afresh', ({ reason }: { reason: string }) => cb.startAfresh(reason))
  link.on('permission-answer', ({ requestId, allow }: { requestId: string; allow: boolean }) => cb.permissionAnswer(requestId, allow))
  // what an admin asks of this desk: its signing key, and signing Claude Code in (admin.ts)
  answerAdmins(link)

  const facts: Facts = {
    getFact: key => store.getFact(key),
    setFact: (key, value) => {
      store.setFact(key, value)
      tell()
    },
  }

  /** A reply's files: checked here (this is where the agent's secrets are), then sent as bytes. */
  function filesOf(args: Record<string, unknown> | undefined): Upload[] {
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
    return downloaded(await saveAll(attachments, join(config.stateDir, 'inbox')))
  }

  const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })

  return {
    facts,
    me: () => hello?.bot ?? { id: '', name: '' },
    instructions: () => hello?.instructions ?? '',
    tools: () => hello?.tools ?? [],
    async call(name, args) {
      try {
        const local = localPart(name)
        if (local === 'download') return text(await download(args))
        const files = local === 'upload' ? filesOf(args) : []
        return await link.call<ToolResult>('tool', { name, args, ...(files.length ? { files } : {}) })
      } catch (e) {
        return text(`${name} failed: ${e instanceof Error ? e.message : String(e)}`, true)
      }
    },
    markRead: messageId => void link.call('read', { messageId }).catch(e => log(`read: ${e}`)),
    askPermission: request => link.call('ask-permission', { request }).then(() => {}),
    stopGate: alreadyBlocked => link.call('stop-gate', { alreadyBlocked }),
    announceFreshStart: marker => link.call('fresh-start', { marker }).then(() => {}),
    // answered, so the post office holds everything back before this process ends its session
    async park() {
      parked = true
      const now = state()
      await link.call('session', now)
      told = JSON.stringify(now)
    },
    orders(listener) {
      onOrders = listener
      // those standing when this process signed in, once the caller has what this returns
      const standing = hello?.orders
      if (standing) queueMicrotask(() => listener(standing))
      return (id, written) => insist(() => link.call('ready', { id, written }), log)
    },
    async start() {
      link.start()
      await firstHello
    },
    async stop() {
      link.stop()
    },
  }
}
