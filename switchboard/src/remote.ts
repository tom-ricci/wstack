/**
 * Remote Control for a headless session: the host mirrors its session into claude.ai/code and the
 * Claude app, the way an interactive Claude Code does with --remote-control, which a headless one
 * cannot. It uses the Agent SDK's bridge module (marked alpha: pinned with the SDK, and covered by
 * remote.test.ts so a change in its shape fails loudly).
 *
 * - One Remote Control session per agent, made once and kept in the record, so a restart reattaches
 *   to the same session in the app instead of making a new one.
 * - Out: what the session says (assistant, user and system messages) and each turn's end.
 * - In: what is typed in the app goes into the session as a message from the account's owner, and
 *   the app's stop button interrupts the turn.
 * - The account is the agent's own Claude login, read from ~/.claude/.credentials.json each time,
 *   since the CLI keeps it fresh there.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { Store } from './store.ts'

export type Bridge = {
  createCodeSession: (baseUrl: string, accessToken: string, title: string, timeoutMs: number, tags?: string[], gitContext?: undefined, cwd?: string) => Promise<unknown>
  fetchRemoteCredentials: (sessionId: string, baseUrl: string, accessToken: string, timeoutMs: number) => Promise<unknown>
  attachBridgeSession: (opts: Record<string, unknown>) => Promise<Handle>
}
export type Handle = {
  isConnected(): boolean
  write(msg: unknown): void
  sendResult(): void
  reportState(state: 'idle' | 'running' | 'requires_action'): void
  getSequenceNum(): number
  reconnectTransport(opts: { ingressToken: string; apiBaseUrl: string; epoch?: number }): Promise<void>
  flush(): Promise<void>
  close(): void
}
type Attachment = { file_uuid: string; file_name: string; is_image?: boolean }
type Credentials = { worker_jwt: string; api_base_url: string; expires_in: number; worker_epoch: number }

const BASE = 'https://api.anthropic.com'
const MIRRORED = new Set(['assistant', 'user', 'system'])

/** The media type of an image, from its first bytes; null when it is not one the model reads. */
export function imageType(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg'
  if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif'
  if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

export function readAccessToken(home = process.env.HOME ?? ''): string | null {
  try {
    return (JSON.parse(readFileSync(`${home}/.claude/.credentials.json`, 'utf8')) as { claudeAiOauth?: { accessToken?: string } }).claudeAiOauth?.accessToken ?? null
  } catch {
    return null
  }
}

export class RemoteMirror {
  private handle: Handle | null = null
  private sessionId: string | null = null
  private refresh: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  /** What is typed in the app, for the host to hand to the session. */
  onPrompt: ((content: unknown) => void) | null = null
  /** The app's stop button. */
  onInterrupt: (() => void) | null = null
  /** The app's model, thinking and effort pickers, passed to the session (Query's own methods). */
  controls: {
    setModel?: (model: string | undefined) => Promise<void>
    setMaxThinkingTokens?: (tokens: number | null, display?: 'summarized' | 'omitted' | 'highlights' | null) => Promise<void>
    applyFlagSettings?: (settings: Record<string, unknown>) => Promise<void>
    setPermissionMode?: (mode: string) => Promise<void>
    stopTask?: (taskId: string) => Promise<void>
    backgroundTasks?: (toolUseId?: string) => Promise<boolean>
  } = {}
  /** Every message that comes in from the app, as it is (for looking at what the app sends). */
  onRaw: ((m: unknown) => void) | null = null

  constructor(
    private readonly bridge: Bridge,
    private readonly store: Store,
    private readonly title: string,
    private readonly log: (line: string) => void,
    private readonly token: () => string | null = () => readAccessToken(),
    private readonly cwd = process.cwd(),
    private readonly filesDir = join(process.env.HOME ?? '.', '.local/state/switchboard/remote-files'),
  ) {}

  /** Makes or finds the session and connects to it. Retries on its own when it cannot. */
  async start(): Promise<void> {
    if (this.stopped) return
    try {
      await this.connect()
    } catch (e) {
      this.log(`remote control: ${e instanceof Error ? e.message : e}; trying again in a minute`)
      this.retry(60_000)
    }
  }

  private retry(ms: number): void {
    if (this.stopped) return
    if (this.refresh) clearTimeout(this.refresh)
    this.refresh = setTimeout(() => void this.start(), ms)
  }

  private async connect(): Promise<void> {
    const token = this.token()
    if (!token) throw new Error('no Claude login to connect with')
    this.sessionId = this.store.getFact('rc_session')
    if (!this.sessionId) {
      const made = await this.bridge.createCodeSession(BASE, token, this.title, 15_000, undefined, undefined, this.cwd)
      if (typeof made !== 'string') throw new Error(`could not make the session: ${JSON.stringify(made)}`)
      this.sessionId = made
      this.store.setFact('rc_session', made)
      this.log(`remote control: made session ${made} "${this.title}"`)
    }
    const creds = await this.credentials(token)
    this.handle?.close()
    this.handle = await this.bridge.attachBridgeSession({
      sessionId: this.sessionId,
      ingressToken: creds.worker_jwt,
      apiBaseUrl: creds.api_base_url,
      epoch: creds.worker_epoch,
      initialSequenceNum: Number(this.store.getFact('rc_sequence') ?? 0),
      onInboundMessage: async (m: { type?: string; message?: { content?: unknown }; file_attachments?: Attachment[] }) => {
        this.onRaw?.(m)
        if (m.type !== 'user' || m.message?.content === undefined) return
        const files = m.file_attachments ?? []
        this.onPrompt?.(files.length ? await this.withAttachments(m.message.content, files) : m.message.content)
      },
      onInterrupt: () => this.onInterrupt?.(),
      onSetModel: async (model?: string) => this.apply('model', () => this.controls.setModel?.(model)),
      onSetMaxThinkingTokens: async (tokens?: number | null, display?: 'summarized' | 'omitted' | 'highlights' | null) =>
        this.apply('thinking', () => this.controls.setMaxThinkingTokens?.(tokens ?? null, display)),
      onStopTask: async (taskId: string) => {
        if (!this.controls.stopTask) throw new Error('not supported here')
        await this.controls.stopTask(taskId)
      },
      onBackgroundTasks: async (toolUseId?: string) => (this.controls.backgroundTasks ? this.controls.backgroundTasks(toolUseId) : false),
      // the name is the agent's, set by its team: the app's rename is kept for this session only
      onRenameSession: (title: string) => (this.log(`remote control: renamed "${title}" in the app`), { ok: true }),
      onSetPermissionMode: (mode: string) => {
        if (!this.controls.setPermissionMode) return { ok: false, error: 'not supported here' }
        this.controls.setPermissionMode(mode).catch(e => this.log(`remote control: permission mode failed: ${e}`))
        this.log(`remote control: permission mode ${mode} from the app`)
        return { ok: true }
      },
      // answered at once (the bridge wants a verdict, not a promise); the session applies it next
      onApplyFlagSettings: (settings: Record<string, unknown>) => {
        if (!this.controls.applyFlagSettings) return { ok: false, error: 'not supported here' }
        this.controls.applyFlagSettings(settings).catch(e => this.log(`remote control: settings failed: ${e}`))
        this.log(`remote control: settings ${JSON.stringify(settings).slice(0, 120)}`)
        return { ok: true }
      },
      onClose: (code?: number) => {
        this.log(`remote control: connection closed (${code ?? 'no code'})`)
        this.handle = null
        // superseded by another worker of the same session: that one is the agent now
        if (code === 4090) return
        this.retry(5_000)
      },
    })
    this.log(`remote control: connected to ${this.sessionId}`)
    // the worker's credentials run out: get new ones a while before they do
    this.refresh = setTimeout(() => void this.renew(), Math.max(60, creds.expires_in - 600) * 1000)
  }

  private async credentials(token: string): Promise<Credentials> {
    const creds = (await this.bridge.fetchRemoteCredentials(this.sessionId!, BASE, token, 15_000)) as Credentials | { reason?: string } | null
    if (!creds || !('worker_jwt' in creds)) {
      // the session is gone on the server's side: make a new one next time
      if (creds && (creds as { reason?: string }).reason === 'request_rejected') this.store.setFact('rc_session', '')
      throw new Error(`no worker credentials: ${JSON.stringify(creds)}`)
    }
    return creds
  }

  private async renew(): Promise<void> {
    try {
      const token = this.token()
      if (!token || !this.handle) return void this.start()
      const creds = await this.credentials(token)
      await this.handle.reconnectTransport({ ingressToken: creds.worker_jwt, apiBaseUrl: creds.api_base_url, epoch: creds.worker_epoch })
      this.refresh = setTimeout(() => void this.renew(), Math.max(60, creds.expires_in - 600) * 1000)
    } catch (e) {
      this.log(`remote control: renewing failed (${e}); reconnecting`)
      this.retry(5_000)
    }
  }

  private async apply(what: string, f: () => Promise<void> | undefined): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const done = f()
      if (!done) return { ok: false, error: `${what} cannot be changed here` }
      await done
      this.log(`remote control: ${what} changed from the app`)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  }

  /**
   * Files attached in the app come as ids: images go into the prompt as images, anything else is
   * saved next to the record and named in the prompt, so the agent can open it.
   */
  private async withAttachments(content: unknown, files: Attachment[]): Promise<unknown[]> {
    const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? [...content] : []
    const token = this.token()
    for (const f of files) {
      try {
        if (!token) throw new Error('no login')
        const response = await fetch(`${BASE}/api/oauth/files/${encodeURIComponent(f.file_uuid)}/content`, { headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' } })
        if (!response.ok) throw new Error(`status ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        const media = imageType(bytes)
        if (f.is_image && media) blocks.push({ type: 'image', source: { type: 'base64', media_type: media, data: Buffer.from(bytes).toString('base64') } })
        else {
          mkdirSync(this.filesDir, { recursive: true })
          const path = join(this.filesDir, `${f.file_uuid.slice(0, 8)}-${f.file_name.replace(/[^\w.-]/g, '_')}`)
          writeFileSync(path, bytes)
          blocks.push({ type: 'text', text: `(attached in the app: ${path})` })
        }
      } catch (e) {
        this.log(`remote control: could not fetch ${f.file_name}: ${e}`)
        blocks.push({ type: 'text', text: `(an attachment, ${f.file_name}, could not be fetched)` })
      }
    }
    return blocks
  }

  /** One message from the session's output, mirrored to the app. */
  observe(message: unknown): void {
    const h = this.handle
    if (!h?.isConnected()) return
    const m = message as { type?: string; command_uuid?: string; state?: string }
    try {
      if (m.type === 'result') {
        h.sendResult()
        h.reportState('idle')
      } else if (m.type === 'command_lifecycle' && m.state === 'started') h.reportState('running')
      else if (m.type && MIRRORED.has(m.type)) h.write(message)
      this.store.setFact('rc_sequence', String(h.getSequenceNum()))
    } catch (e) {
      this.log(`remote control: write failed: ${e}`)
    }
  }

  /** A message the host handed the session, shown in the app as the prompt it is. */
  prompt(uuid: string, content: string): void {
    this.observe({ type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content } })
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.refresh) clearTimeout(this.refresh)
    await this.handle?.flush().catch(() => {})
    this.handle?.close()
  }
}
