/**
 * The harness's side of the manager: asking its router who a message is for, passing a message
 * on, previews of a message's files, telling its supervisor that a session stopped, and a deploy's
 * orders. What an agent is told and the tools it gets are in tools.ts.
 */

import type { CoreOptions, Switchboard } from './core.ts'
import type { Handover, PassRequest, SelectRequest } from './router.ts'
import { FILE_LIMITS, fileKind, unread, type AttachmentInfo, type FileIn } from './attachments.ts'

/**
 * A message's files that the router reads, fetched to be sent to it, within its limits. Anything
 * else, or anything that cannot be fetched, is left out (the router says so).
 */
export async function fetchFiles(attachments: AttachmentInfo[], fetcher: typeof fetch = fetch): Promise<FileIn[]> {
  const files: FileIn[] = []
  const skipped = unread(attachments)
  for (const [index, a] of attachments.slice(0, FILE_LIMITS.files).entries()) {
    if (!a.url || skipped[index]) continue
    try {
      const response = await fetcher(a.url, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) continue
      const bytes = Buffer.from(await response.arrayBuffer())
      if (!fileKind(a.type, a.name, bytes.length)) continue
      files.push({ index, name: a.name, type: a.type, data: bytes.toString('base64') })
    } catch {}
  }
  return files
}

/**
 * What a harness asks of the manager: the router's decisions and passes, previews of a message's
 * files, and the supervisor. A desk in the post office is in the manager's own process and is
 * given the manager itself; a harness in an agent's container asks over HTTP (httpManager).
 */
export type ManagerService = {
  select(request: SelectRequest, signal?: AbortSignal): Promise<{ wake?: string[]; reading?: string; loop?: string; attachments?: string; need?: string }>
  preview(request: { attachments: AttachmentInfo[]; files: FileIn[] }, signal?: AbortSignal): Promise<{ attachments?: string }>
  pass(request: PassRequest, signal?: AbortSignal): Promise<{ next: string | null; reasons: string[]; stillHeld?: boolean }>
  report(report: { agent: string; event: 'failed'; error?: string }, signal?: AbortSignal): Promise<{ action?: string; reason?: string }>
  /** The messages passed to an agent since it last asked. */
  handovers(agent: string, signal?: AbortSignal): Handover[] | Promise<Handover[]>
  /** A deploy's orders for an agent: one to get ready for, and when parked agents were last let go. Null from a manager that has none. */
  orders(agent: string, signal?: AbortSignal): Orders | null | Promise<Orders | null>
  /** An agent's harness says it has handed off and parked. */
  ready(report: { agent: string; id: string; written: boolean }, signal?: AbortSignal): unknown
}

/** The manager at an address, asked over HTTP. */
export function httpManager(address: string, fetcher: typeof fetch = fetch): ManagerService {
  const post = async (path: string, body: unknown, signal: AbortSignal | undefined, mustBeOk: boolean) => {
    const response = await fetcher(new URL(path, address).href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })
    if (mustBeOk && !response.ok) throw new Error(`the manager answered ${response.status}`)
    return response.json()
  }
  return {
    select: (request, signal) => post('/select', request, signal, true),
    preview: (request, signal) => post('/preview', request, signal, true),
    pass: (request, signal) => post('/pass', request, signal, false),
    report: (report, signal) => post('/report', report, signal, false),
    handovers: async (agent, signal) => (await fetcher(new URL(`/handovers?agent=${encodeURIComponent(agent)}`, address).href, { signal })).json(),
    orders: async (agent, signal) => {
      const response = await fetcher(new URL(`/orders?agent=${encodeURIComponent(agent)}`, address).href, { signal })
      return response.ok ? response.json() : null
    },
    ready: (report, signal) => post('/ready', report, signal, true),
  }
}

/** An answer within ms, or none: a manager that takes longer is treated as one that cannot be reached. */
function within<T>(ms: number, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(ms)
  const late = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error(`no answer in ${ms / 1000} s`))))
  return Promise.race([ask(signal), late])
}

/** What the harness (core.ts) is given to reach the router and the supervisor. */
export type Routing = Required<Pick<CoreOptions, 'selector' | 'passer' | 'previewer' | 'report'>>

/**
 * The harness's side of the manager, the same wherever the manager is. `me` is this agent's bot
 * id, read when it is needed (it is known once the bot has connected); startAfresh is what the
 * supervisor's answer to a refused turn sets off.
 */
export function routing(manager: ManagerService, me: () => string, startAfresh: (reason: string) => void, log: (line: string) => void, fetcher: typeof fetch = fetch): Routing {
  return {
    // no answer in time means no decision. A message with files is asked about without them;
    // the router asks the first harness to ask for them
    async selector(request) {
      const attachments = request.message.attachments ?? []
      // where the files are is for fetching them here, not for the router
      const listed = attachments.length > 0 ? { attachments: attachments.map(({ url: _url, ...a }) => a) } : {}
      // files are converted before the model is asked, or another harness is sending them
      const ask = (files?: FileIn[]) =>
        within(attachments.length > 0 ? 120_000 : 14_000, signal => manager.select({ ...request, message: { ...request.message, ...listed, ...(files ? { files } : {}) } }, signal))
      try {
        let decision = await ask()
        if (decision.need === 'files') decision = await ask(await fetchFiles(attachments, fetcher))
        return Array.isArray(decision.wake)
          ? { wake: decision.wake, reading: decision.reading, ...(typeof decision.loop === 'string' ? { loop: decision.loop } : {}), ...(typeof decision.attachments === 'string' ? { attachments: decision.attachments } : {}) }
          : null
      } catch (e) {
        log(`router unreachable: ${e}`)
        return null
      }
    },
    // for a message the router is not asked about: its files are fetched here and converted
    // where the router's are (the manager's converter). null: none
    async previewer(attachments) {
      try {
        const files = await fetchFiles(attachments, fetcher)
        // a voice memo is transcribed first
        const answer = await within(120_000, signal => manager.preview({ attachments: attachments.map(({ url: _url, ...a }) => a), files }, signal))
        return answer.attachments || null
      } catch (e) {
        log(`previews: ${e}`)
        return null
      }
    },
    async passer(request) {
      try {
        return await within(20_000, signal => manager.pass(request, signal))
      } catch (e) {
        log(`router unreachable: ${e}`)
        return null
      }
    },
    // the manager also supervises: told when this session stops, it may answer that the agent should start afresh
    report(event, error) {
      void within(10_000, signal => manager.report({ agent: me(), event, error }, signal))
        .then(answer => {
          if (answer.action === 'fresh start') startAfresh(answer.reason ?? 'a message was refused by the model')
        })
        .catch(e => log(`manager unreachable: ${e}`))
    },
  }
}

/** Messages other agents passed to this one wait at the router until collected. */
export function pollHandovers(core: Switchboard, manager: ManagerService, me: () => string, log: (line: string) => void): ReturnType<typeof setInterval> {
  return setInterval(() => {
    void within(5000, async signal => manager.handovers(me(), signal))
      .then(async list => {
        for (const h of list) await core.onHandover(h.message, h.from, h.reason)
      })
      .catch(e => log(`handovers: ${e}`))
  }, 2000)
}

export type Orders = { prepare: { id: string; reason?: string; notes?: string; others: string[] } | null; releasedAt: number }

/** Says what a deploy is waiting to hear until it is heard, for up to a minute. */
export async function insist(say: () => Promise<unknown>, log: (line: string) => void): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try {
      await say()
      return
    } catch (e) {
      log(`ready: ${e}`)
    }
    await new Promise(r => setTimeout(r, 2000))
  }
}

/**
 * Deploys, for a harness in an agent's own container: it asks the manager every two seconds
 * whether a deploy is coming for this agent, and whether parked agents may go on. onOrders gets
 * each answer. What comes back tells the manager this agent has handed off and parked. (Behind a
 * post office the orders come over the link instead: linked.ts.)
 */
export function pollOrders(manager: ManagerService, me: () => string, onOrders: (orders: Orders) => void, log: (line: string) => void): (id: string, written: boolean) => Promise<void> {
  let failing = false
  setInterval(() => {
    void within(5000, async signal => manager.orders(me(), signal))
      .then(orders => {
        failing = false
        // an older manager has no orders: nothing to do
        if (orders && typeof orders.releasedAt === 'number') onOrders(orders)
      })
      .catch(e => {
        if (!failing) log(`orders: ${e}`)
        failing = true
      })
  }, 2000)
  return (id, written) => insist(() => within(5000, async signal => manager.ready({ agent: me(), id, written }, signal)), log)
}
