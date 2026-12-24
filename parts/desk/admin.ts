/**
 * What an admin asks of this desk through the office (the office bot's /wstack and the wstack
 * CLI, by way of the manager): the agent's public signing key, and signing Claude Code in.
 *
 * The link's calls, from the post office to the desk:
 *
 *   signing-key                → { key: string | null }   ~/.ssh/signing_ed25519.pub, made on the first start
 *   login-start { console? }   → { url, code? }           starts the sign-in; url is where to sign in
 *   login-code { code }        → { ok, message }          Claude Code: the code the sign-in page shows,
 *                                                         typed into that login. Codex: waits a while
 *                                                         for the sign-in to finish (code is ignored)
 *   login-expires              → { expiresAt }           when Claude Code's login runs out (ms), or null:
 *                                                         no date (a token, an API key, a Codex agent)
 *   desktop-link               → { url, expiresAt }      opens the agent's desktop, for an hour (desktop.ts)
 *   remote-control-pair        → { code, expiresAt, name } a code to type in the ChatGPT app, pairing a
 *                                                         device with a Codex agent's Remote Control
 *                                                         (answered in linked.ts, by the session)
 *
 * Signing in is Claude Code's own flow for a machine without a browser: `claude auth login` prints
 * a link, the page behind it shows a code once the person has signed in, and the command waits for
 * that code on its input. The person opens the link wherever they are, and the code comes back the
 * same way it went. A login waits ten minutes for its code, then gives up. The login it makes is
 * kept in the agent's home (~/.claude/.credentials.json); the session uses it once it starts again.
 *
 * A Codex agent (WSTACK_HARNESS=codex) signs in with ChatGPT the other way round: the link comes
 * with a code that the person types on OpenAI's page, and nothing comes back (codex/login.ts).
 */

import { readFileSync } from 'fs'
import { join } from 'path'
import type { Peer } from '@wstack/common/link.ts'
import { CodexLogin } from './codex/login.ts'
import { Desktop } from './desktop.ts'

/** How long a started login waits for its code. */
export const LOGIN_WAIT_MS = 10 * 60_000

type Proc = {
  stdin: { write(data: string): unknown; flush?(): unknown }
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
  kill(): void
}

export type LoginOptions = {
  /** The command that is Claude Code (its arguments follow): the claude on PATH by default. */
  command?: string[]
  /** How long to wait for the link, and for the answer to a code. */
  linkWaitMs?: number
  codeWaitMs?: number
}

const URL_LINE = /(https:\/\/\S+)/

/** One sign-in at a time: starting another ends the one before. */
export class Login {
  private proc: Proc | null = null
  private output = ''
  private exit: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly command: string[]

  constructor(private readonly options: LoginOptions = {}) {
    this.command = options.command ?? [process.env.CLAUDE_BIN ?? Bun.which('claude') ?? 'claude']
  }

  /** Starts `claude auth login` and returns the link to sign in at. */
  async start(console = false): Promise<{ url: string }> {
    this.stop()
    const env: Record<string, string | undefined> = { ...process.env, BROWSER: 'true' }
    // a token in the environment would be used instead of the login this makes
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    delete env.ANTHROPIC_API_KEY
    const proc = Bun.spawn([...this.command, 'auth', 'login', ...(console ? ['--console'] : [])], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env,
    }) as unknown as Proc
    this.proc = proc
    this.output = ''
    this.exit = null
    void this.read(proc, proc.stdout)
    void this.read(proc, proc.stderr)
    void proc.exited.then(code => {
      if (this.proc === proc) this.exit = code
    })
    this.timer = setTimeout(() => this.stop(), LOGIN_WAIT_MS)
    const url = await this.until(() => {
      // a whole line, so a link split between two reads is not cut short
      const line = this.output.split('\n').slice(0, -1).find(l => URL_LINE.test(l) && /oauth|authorize|login/.test(l))
      return line ? URL_LINE.exec(line)![1]! : null
    }, this.options.linkWaitMs ?? 30_000)
    if (!url) {
      const said = this.tail()
      this.stop()
      throw new Error(`claude auth login gave no link to sign in at${said ? `: ${said}` : ''}`)
    }
    return { url }
  }

  /** Types the code into the waiting login, and says whether it signed in. */
  async code(code: string): Promise<{ ok: boolean; message: string }> {
    const proc = this.proc
    if (!proc || this.exit !== null) return { ok: false, message: 'no sign-in is waiting for a code (it waits ten minutes): start one again' }
    const before = this.output.length
    proc.stdin.write(code.trim() + '\n')
    proc.stdin.flush?.()
    const done = await this.until(() => {
      const after = this.output.slice(before)
      if (this.exit !== null) return this.exit === 0 ? 'ok' : 'failed'
      return /invalid|expired|error/i.test(after) ? 'refused' : null
    }, this.options.codeWaitMs ?? 60_000)
    // what it said last, without its prompt for the code
    const said = this.output.slice(before).split('\n').map(l => l.replace(/^.*paste code[^>]*>\s*/i, '').trim()).filter(Boolean).at(-1) ?? ''
    if (done === 'ok') {
      this.stop()
      return { ok: true, message: said || 'signed in' }
    }
    if (done === 'refused') return { ok: false, message: `${said || 'the code was refused'}; try the code again, or start again` }
    const message = done === 'failed' ? `the login ended without signing in${said ? `: ${said}` : ''}` : 'no answer to the code within a minute'
    this.stop()
    return { ok: false, message }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    try {
      this.proc?.kill()
    } catch {}
    this.proc = null
  }

  private tail(): string {
    return this.output.trim().split('\n').slice(-2).join(' ').slice(0, 300)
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
      // ended with nothing more to read
      if (this.exit !== null) return check()
      if (Date.now() > end) return null
      await Bun.sleep(50)
    }
  }
}

/**
 * When the login Claude Code runs on stops working, however much it is used: null when it has no
 * such date (the office's token, an API key) or there is no login. `claude auth status` says so, as
 * JSON, with exit code 1 when signed out.
 */
export async function loginExpiresAt(command = [process.env.CLAUDE_BIN ?? Bun.which('claude') ?? 'claude']): Promise<number | null> {
  const proc = Bun.spawn([...command, 'auth', 'status'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 20_000 })
  const status = JSON.parse(await new Response(proc.stdout).text()) as { loginExpiresAt?: string | null }
  const at = Date.parse(status.loginExpiresAt ?? '')
  return Number.isNaN(at) ? null : at
}

/** The agent's public signing key, or null before its first start has made one. */
export function signingKey(home = process.env.HOME ?? ''): string | null {
  try {
    return readFileSync(join(home, '.ssh', 'signing_ed25519.pub'), 'utf8').trim() || null
  } catch {
    return null
  }
}

/** What signs the agent in: Claude Code's login, or Codex's (codex/login.ts). */
export type SignIn = {
  start(console?: boolean): Promise<{ url: string; code?: string }>
  code(code: string): Promise<{ ok: boolean; message: string }>
}

/** Answers the admins' calls on this desk's link. */
export function answerAdmins(link: Peer, login: SignIn = process.env.WSTACK_HARNESS === 'codex' ? new CodexLogin() : new Login(), home?: string): void {
  link.handle('signing-key', () => ({ key: signingKey(home) }))
  link.handle('login-start', (args?: { console?: boolean }) => login.start(args?.console === true))
  // Codex renews its login as it goes, and names no date it ends
  link.handle('login-expires', async () => ({ expiresAt: process.env.WSTACK_HARNESS === 'codex' ? null : await loginExpiresAt() }))
  link.handle('desktop-link', () => new Desktop().link())
  link.handle('login-code', ({ code }: { code: string }) => login.code(String(code ?? '')))
}
