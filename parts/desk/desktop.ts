/**
 * What this desk does with the agent's desktop (parts/desktop), the container beside it: a picture
 * of its screen for the cards the admins answer, and a link that lets one of them in.
 *
 * The link is a grant of screen-relay's: a credential of its own that may watch and control, and ends
 * within the hour. It may connect more than once: the viewer drops its connection whenever its tab is
 * out of sight, and opens another when it's back. The session's own token, which opens everything, is a
 * file the two containers share, and never leaves this pod. It exists only when the desktop can be
 * reached from outside (desktop.publicUrl in the chart); without that, screen-relay listens on
 * localhost and asks for none.
 *
 * The chart sets SCREEN_RELAY_URL, and with a publicUrl SCREEN_RELAY_TOKEN_FILE and
 * WSTACK_DESKTOP_URL.
 */

import { readFileSync } from 'fs'
import type { Upload } from '@wstack/common/types.ts'

/** How long a link lasts, and whoever came in by it: screen-relay's longest. */
export const LINK_SECONDS = 3600

export class Desktop {
  constructor(
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  /** A link that opens the desktop for an hour, with control of it. */
  async link(): Promise<{ url: string; expiresAt: number }> {
    if (!this.env.SCREEN_RELAY_URL) throw new Error('this agent has no desktop')
    const at = this.env.WSTACK_DESKTOP_URL
    if (!at) throw new Error("this agent's desktop can't be opened from outside (desktop.publicUrl in the chart)")
    const response = await this.ask(`/grants/control?ttl=${LINK_SECONDS}`, 'POST')
    const { token, expires_in } = (await response.json()) as { token: string; expires_in: number }
    // in the fragment, which a browser keeps to itself: no server on the way sees it
    return { url: `${at.replace(/\/+$/, '')}/#token=${token}&scope=control`, expiresAt: Date.now() + expires_in * 1000 }
  }

  /** The whole screen as it is now. */
  async screenshot(): Promise<Upload> {
    if (!this.env.SCREEN_RELAY_URL) throw new Error('you have no desktop')
    const response = await this.ask('/screenshot.png', 'GET')
    return { name: 'desktop.png', data: Buffer.from(await response.arrayBuffer()).toString('base64') }
  }

  private async ask(path: string, method: string): Promise<Response> {
    const file = this.env.SCREEN_RELAY_TOKEN_FILE
    let response: Response
    try {
      const headers = file ? { authorization: `Bearer ${readFileSync(file, 'utf8').trim()}` } : undefined
      response = await this.fetcher(this.env.SCREEN_RELAY_URL! + path, { method, headers, signal: AbortSignal.timeout(15_000) })
    } catch {
      // no token file yet, or nothing listening: it starts itself again when a part of it ends
      throw new Error("the desktop isn't answering: it may be starting. Try again in a minute")
    }
    if (!response.ok) throw new Error(`the desktop refused: ${response.status} ${(await response.text()).slice(0, 200)}`)
    return response
  }
}
