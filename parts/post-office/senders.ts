/**
 * Who is speaking to the post office: every agent signs in with its link token, every program
 * with its program token, and this is the one place a token is turned into a sender. Tokens are
 * kept only as hashes, a token can name one sender only (an agent's token is never also a
 * program's), and a bearer header is read the same way for every route.
 *
 * The front door's keys are not here: they belong to agents outside the office, and live in the
 * door's own pod (parts/front-door/keys.ts). The door itself is a program, with a token here.
 */

import { createHash } from 'crypto'

export type Sender = { kind: 'agent' | 'program'; name: string }

const hash = (token: string) => createHash('sha256').update(token).digest('hex')

/** Below this a token is guessable: refused when it is added. */
const MIN_TOKEN_LENGTH = 20

export class Senders {
  private readonly byHash = new Map<string, Sender>()

  add(token: string, sender: Sender): void {
    if (token.length < MIN_TOKEN_LENGTH) throw new Error(`${sender.kind} ${sender.name}: its token is shorter than ${MIN_TOKEN_LENGTH} characters`)
    const key = hash(token)
    const held = this.byHash.get(key)
    if (held) throw new Error(`${sender.kind} ${sender.name} has the same token as ${held.kind} ${held.name}`)
    this.byHash.set(key, sender)
  }

  /** The sender a token belongs to, of the kind asked for, or null. */
  who(token: string | null | undefined, kind: Sender['kind']): Sender | null {
    if (!token) return null
    const sender = this.byHash.get(hash(token))
    return sender?.kind === kind ? sender : null
  }

  /** The same, from an Authorization header (Bearer <token>). */
  bearer(request: Request, kind: Sender['kind']): Sender | null {
    const auth = request.headers.get('authorization') ?? ''
    return auth.startsWith('Bearer ') ? this.who(auth.slice(7).trim(), kind) : null
  }
}
