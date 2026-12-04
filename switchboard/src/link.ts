/**
 * The link between the post office and an agent: one WebSocket, opened by the agent and signed in
 * with its own token. Over it go calls both ways (each answered by a result), one-way events, and
 * deliveries: the messages the post office hands to the agent's session.
 *
 * Deliveries are numbered and kept by the post office until the agent acknowledges them, so a
 * dropped connection or a restart on either side loses nothing. The agent remembers the last number
 * it handed to its session and drops anything at or below it, so nothing arrives twice either.
 */

import type { ServerWebSocket } from 'bun'

export type Frame =
  | { t: 'call'; id: number; method: string; args?: unknown }
  | { t: 'result'; id: number; ok: true; value?: unknown }
  | { t: 'result'; id: number; ok: false; error: string }
  | { t: 'event'; name: string; data?: unknown }
  | { t: 'deliver'; seq: number; data: unknown }
  | { t: 'ack'; seq: number }

export type Handler = (args: any) => unknown | Promise<unknown>

/** The longest a call waits for its result. Tool calls can take this long (a big download). */
export const CALL_TIMEOUT_MS = 120_000

export class LinkClosed extends Error {
  constructor() {
    super('the link is down')
  }
}

/**
 * One end of a link: calls out, answers calls in, events both ways. It outlives a connection: a
 * new socket is attached with attach(), and calls made while none is attached fail at once.
 */
export class Peer {
  private socket: { send(data: string): unknown } | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private handlers = new Map<string, Handler>()
  private listeners = new Map<string, ((data: any) => void)[]>()
  onDeliver: ((seq: number, data: unknown) => void) | null = null
  onAck: ((seq: number) => void) | null = null

  constructor(protected readonly log: (line: string) => void = () => {}) {}

  get connected(): boolean {
    return this.socket !== null
  }

  attach(socket: { send(data: string): unknown }): void {
    this.socket = socket
  }

  /** The socket went away: whatever was waiting for an answer over it fails. */
  detach(socket?: unknown): void {
    if (socket !== undefined && socket !== this.socket) return
    this.socket = null
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new LinkClosed())
      this.pending.delete(id)
    }
  }

  handle(method: string, handler: Handler): void {
    this.handlers.set(method, handler)
  }

  on(name: string, listener: (data: any) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener])
  }

  send(frame: Frame): boolean {
    if (!this.socket) return false
    try {
      this.socket.send(JSON.stringify(frame))
      return true
    } catch (e) {
      this.log(`link: send failed: ${e}`)
      return false
    }
  }

  call<T = unknown>(method: string, args?: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      if (!this.socket) return reject(new LinkClosed())
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method}: no answer in ${Math.round(timeoutMs / 1000)} s`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      if (!this.send({ t: 'call', id, method, args })) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new LinkClosed())
      }
    })
  }

  emit(name: string, data?: unknown): boolean {
    return this.send({ t: 'event', name, data })
  }

  /** A frame from the other end. */
  async receive(raw: string): Promise<void> {
    let frame: Frame
    try {
      frame = JSON.parse(raw) as Frame
    } catch {
      return this.log('link: a frame that is not JSON')
    }
    switch (frame.t) {
      case 'call': {
        const handler = this.handlers.get(frame.method)
        if (!handler) {
          this.send({ t: 'result', id: frame.id, ok: false, error: `no method ${frame.method}` })
          return
        }
        try {
          const value = await handler(frame.args)
          this.send({ t: 'result', id: frame.id, ok: true, value })
        } catch (e) {
          this.send({ t: 'result', id: frame.id, ok: false, error: e instanceof Error ? e.message : String(e) })
        }
        return
      }
      case 'result': {
        const p = this.pending.get(frame.id)
        if (!p) return
        this.pending.delete(frame.id)
        clearTimeout(p.timer)
        if (frame.ok) p.resolve(frame.value)
        else p.reject(new Error(frame.error))
        return
      }
      case 'event':
        for (const listener of this.listeners.get(frame.name) ?? []) {
          try {
            listener(frame.data)
          } catch (e) {
            this.log(`link: event ${frame.name} failed: ${e}`)
          }
        }
        return
      case 'deliver':
        this.onDeliver?.(frame.seq, frame.data)
        return
      case 'ack':
        this.onAck?.(frame.seq)
        return
    }
  }
}

/** What the post office keeps of deliveries not yet acknowledged, in order. */
export interface Outbox {
  add(data: unknown): number
  pending(): { seq: number; data: unknown }[]
  ack(seq: number): void
}

/** An outbox in memory, for tests. */
export class MemoryOutbox implements Outbox {
  private items: { seq: number; data: unknown }[] = []
  private seq = 0
  add(data: unknown): number {
    this.items.push({ seq: ++this.seq, data })
    return this.seq
  }
  pending() {
    return [...this.items]
  }
  ack(seq: number) {
    this.items = this.items.filter(i => i.seq > seq)
  }
}

/** The post office's end of one agent's link: deliveries go through the outbox. */
export class AgentLink extends Peer {
  constructor(
    readonly agent: string,
    private readonly outbox: Outbox,
    log?: (line: string) => void,
  ) {
    super(log)
    this.onAck = seq => this.outbox.ack(seq)
  }

  /** Hands something to the agent: kept until acknowledged, sent now if the link is up. */
  deliver(data: unknown): number {
    const seq = this.outbox.add(data)
    this.send({ t: 'deliver', seq, data })
    return seq
  }

  /** A connection came up: everything not yet acknowledged goes again, in order. */
  override attach(socket: { send(data: string): unknown }): void {
    super.attach(socket)
    for (const item of this.outbox.pending()) this.send({ t: 'deliver', seq: item.seq, data: item.data })
  }

  pendingCount(): number {
    return this.outbox.pending().length
  }
}

export type LinkSocketData = { agent: string }

/**
 * The post office's side: a Bun.serve websocket handler and the upgrade that signs an agent in.
 * Each agent has one link; a new connection from the same agent replaces the old one.
 */
export class LinkServer {
  private sockets = new Map<string, ServerWebSocket<LinkSocketData>>()

  constructor(
    private readonly links: Map<string, AgentLink>,
    /** The agent a token belongs to, or null. */
    private readonly whose: (token: string) => string | null,
    private readonly log: (line: string) => void = () => {},
    private readonly onChange: (agent: string, up: boolean) => void = () => {},
  ) {}

  /** For Bun.serve's fetch: upgrades a request to /link with a valid token, else answers it. */
  upgrade(request: Request, server: { upgrade(r: Request, o: { data: LinkSocketData }): boolean }): Response | undefined {
    const auth = request.headers.get('authorization') ?? ''
    const agent = auth.startsWith('Bearer ') ? this.whose(auth.slice(7).trim()) : null
    if (!agent || !this.links.has(agent)) return new Response('a valid agent token is needed', { status: 401 })
    if (server.upgrade(request, { data: { agent } })) return undefined
    return new Response('expected a websocket', { status: 400 })
  }

  readonly websocket = {
    open: (ws: ServerWebSocket<LinkSocketData>) => {
      const agent = ws.data.agent
      const old = this.sockets.get(agent)
      if (old && old !== ws) {
        this.links.get(agent)?.detach(old)
        old.close(4000, 'replaced by a newer connection')
      }
      this.sockets.set(agent, ws)
      this.links.get(agent)?.attach(ws)
      this.log(`link: ${agent} connected`)
      this.onChange(agent, true)
    },
    message: (ws: ServerWebSocket<LinkSocketData>, message: string | Buffer) => {
      void this.links.get(ws.data.agent)?.receive(typeof message === 'string' ? message : message.toString())
    },
    close: (ws: ServerWebSocket<LinkSocketData>) => {
      const agent = ws.data.agent
      if (this.sockets.get(agent) !== ws) return
      this.sockets.delete(agent)
      this.links.get(agent)?.detach(ws)
      this.log(`link: ${agent} disconnected`)
      this.onChange(agent, false)
    },
  }
}

/**
 * The agent's side: keeps a connection to the post office open, opening it again after any drop
 * (1 s, doubling to 30 s). onUp runs after each connection opens, before anything else is read.
 */
export class LinkClient extends Peer {
  private stopped = false
  private ws: WebSocket | null = null
  private delay = 1000

  constructor(
    private readonly url: string,
    private readonly token: string,
    log: (line: string) => void = () => {},
    private readonly onUp: () => void | Promise<void> = () => {},
    private readonly onDown: () => void = () => {},
  ) {
    super(log)
  }

  start(): void {
    this.stopped = false
    this.open()
  }

  stop(): void {
    this.stopped = true
    this.ws?.close()
  }

  /** Acknowledges a delivery: the post office may forget it. */
  ack(seq: number): void {
    this.send({ t: 'ack', seq })
  }

  private open(): void {
    const ws = new WebSocket(this.url, { headers: { authorization: `Bearer ${this.token}` } } as unknown as string[])
    this.ws = ws
    ws.onopen = () => {
      this.delay = 1000
      this.attach(ws)
      void Promise.resolve(this.onUp()).catch(e => this.log(`link: after connecting: ${e}`))
    }
    ws.onmessage = event => void this.receive(String(event.data))
    ws.onclose = () => {
      this.detach(ws)
      this.onDown()
      if (this.stopped) return
      setTimeout(() => this.open(), this.delay)
      this.delay = Math.min(this.delay * 2, 30_000)
    }
    ws.onerror = () => {}
  }
}
