/**
 * A client for `codex app-server`: JSON-RPC 2.0 over its stdin and stdout, one message per line
 * (without the "jsonrpc" field). The client sends requests and notifications; the server sends
 * responses, notifications, and requests of its own (approvals, questions), which the handler
 * answers.
 */

type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } }

export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`)
  }
}

export type Transport = {
  write(line: string): void
  lines: AsyncIterable<string>
  close(): void
}

export class Rpc {
  private next = 1
  private readonly pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }>()
  /** Every notification the server sends. */
  onNotification: (method: string, params: any) => void = () => {}
  /** A request from the server: return its result (or throw to answer with an error). */
  onRequest: (method: string, params: any) => Promise<unknown> = async method => {
    throw new Error(`no handler for ${method}`)
  }
  /** The server's output ended. */
  readonly closed: Promise<void>

  constructor(
    private readonly transport: Transport,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.closed = this.read()
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    const id = this.next++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject })
      this.transport.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n')
    })
  }

  notify(method: string, params?: unknown): void {
    this.transport.write(JSON.stringify({ method, ...(params === undefined ? {} : { params }) }) + '\n')
  }

  close(): void {
    this.transport.close()
  }

  private async read(): Promise<void> {
    try {
      for await (const line of this.transport.lines) {
        if (!line.trim()) continue
        let m: Message
        try {
          m = JSON.parse(line) as Message
        } catch {
          this.log(`codex: not JSON: ${line.slice(0, 200)}`)
          continue
        }
        if (m.method !== undefined && m.id !== undefined) void this.answer(m)
        else if (m.method !== undefined) {
          try {
            this.onNotification(m.method, m.params)
          } catch (e) {
            this.log(`codex: ${m.method}: ${e}`)
          }
        } else if (typeof m.id === 'number' && this.pending.has(m.id)) {
          const p = this.pending.get(m.id)!
          this.pending.delete(m.id)
          if (m.error) p.reject(new RpcError(p.method, m.error.code, m.error.message, m.error.data))
          else p.resolve(m.result)
        }
      }
    } finally {
      for (const p of this.pending.values()) p.reject(new RpcError(p.method, -1, 'the app-server ended'))
      this.pending.clear()
    }
  }

  private async answer(m: Message): Promise<void> {
    try {
      const result = await this.onRequest(m.method!, m.params)
      this.transport.write(JSON.stringify({ id: m.id, result }) + '\n')
    } catch (e) {
      this.transport.write(JSON.stringify({ id: m.id, error: { code: -32000, message: String(e instanceof Error ? e.message : e) } }) + '\n')
    }
  }
}

/** Runs `codex app-server` and speaks to it over its stdin and stdout. */
export function spawnAppServer(command: string[], env: Record<string, string | undefined>, log: (line: string) => void): { transport: Transport; exited: Promise<number> } {
  const proc = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env })
  // its log, to ours: only the lines that say something went wrong
  void (async () => {
    for await (const line of lines(proc.stderr)) if (/\b(ERROR|WARN)\b/.test(line)) log(`codex: ${line.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 400)}`)
  })()
  return {
    transport: {
      write: line => {
        proc.stdin.write(line)
        void proc.stdin.flush()
      },
      lines: lines(proc.stdout),
      close: () => proc.kill(),
    },
    exited: proc.exited,
  }
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, nl)
      buf = buf.slice(nl + 1)
    }
  }
  if (buf) yield buf
}
