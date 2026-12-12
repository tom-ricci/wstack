/**
 * Signing a Codex agent in with ChatGPT: `codex login --device-auth`, Codex's own flow for a
 * machine without a browser. It prints a link and a one-time code; the person opens the link
 * wherever they are, signs in and types the code there, and the command ends once that's done.
 * Nothing comes back to the agent. The login is kept in the agent's Codex home
 * (~/.codex/auth.json), which is the agent's alone: Codex refreshes it as it goes, so one copy
 * serves one agent. Device-code sign-in has to be allowed in the account's ChatGPT security
 * settings.
 *
 * The same calls as Claude Code's login (admin.ts): start() gives the link, here with the code to
 * type; code() then waits a while for the sign-in to finish, and says whether it has.
 */

type Proc = { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(): void }

export type CodexLoginOptions = {
  /** The command that is Codex: the codex on PATH by default. */
  command?: string[]
  linkWaitMs?: number
  codeWaitMs?: number
}

const LINK = /(https:\/\/\S*auth\.openai\.com\S*)/
const CODE = /^\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})\s*$/m

export class CodexLogin {
  private proc: Proc | null = null
  private output = ''
  private exit: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly command: string[]

  constructor(private readonly options: CodexLoginOptions = {}) {
    this.command = options.command ?? [process.env.CODEX_BIN ?? Bun.which('codex') ?? 'codex']
  }

  async start(): Promise<{ url: string; code: string }> {
    this.stop()
    const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: '1' }
    // a key in the environment would be used instead of the login this makes
    delete env.OPENAI_API_KEY
    delete env.CODEX_API_KEY
    const proc = Bun.spawn([...this.command, 'login', '--device-auth'], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env }) as unknown as Proc
    this.proc = proc
    this.output = ''
    this.exit = null
    void this.read(proc, proc.stdout)
    void this.read(proc, proc.stderr)
    void proc.exited.then(code => {
      if (this.proc === proc) this.exit = code
    })
    // the code expires in fifteen minutes
    this.timer = setTimeout(() => this.stop(), 15 * 60_000)
    const found = await this.until(() => {
      const clean = this.output.replace(/\x1b\[[0-9;]*m/g, '')
      const url = LINK.exec(clean)?.[1]
      const code = CODE.exec(clean)?.[1]
      return url && code ? { url, code } : null
    }, this.options.linkWaitMs ?? 30_000)
    if (!found) {
      const said = this.output.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-2).join(' ').slice(0, 300)
      this.stop()
      throw new Error(`codex login gave no link and code${said ? `: ${said}` : ''}`)
    }
    return found
  }

  /** Waits a while for the sign-in to finish (the code is typed on OpenAI's page, not here). */
  async code(_code = ''): Promise<{ ok: boolean; message: string }> {
    if (!this.proc && this.exit === null) return { ok: false, message: 'no sign-in is waiting: start one again' }
    const done = await this.until(() => (this.exit === null ? null : this.exit), this.options.codeWaitMs ?? 60_000)
    if (done === null) return { ok: false, message: 'not signed in yet: enter the code on the page, then try again' }
    this.stop()
    if (done === 0) return { ok: true, message: 'signed in with ChatGPT' }
    const said = this.output.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').at(-1) ?? ''
    return { ok: false, message: `the sign-in ended without signing in${said ? `: ${said}` : ''}` }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    try {
      this.proc?.kill()
    } catch {}
    this.proc = null
  }

  private async read(proc: Proc, stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder()
    try {
      for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
        if (this.proc !== proc) return
        this.output += decoder.decode(chunk, { stream: true })
      }
    } catch {}
  }

  private async until<T>(check: () => T | null, ms: number): Promise<T | null> {
    const end = Date.now() + ms
    for (;;) {
      const found = check()
      if (found !== null) return found
      if (this.exit !== null) return check()
      if (Date.now() > end) return null
      await Bun.sleep(50)
    }
  }
}
