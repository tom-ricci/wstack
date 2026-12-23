/**
 * The wstack daemon: on a person's own computer, it lets the office's agents run commands in the
 * projects its owner names, and hold Claude Code conversations there (chats.ts). It calls out to the office's front door and asks for work, so the
 * computer opens no port, and a computer that sleeps is simply away.
 *
 * This side decides. The office passes on what an agent asks and who it is; which agents, which
 * projects and which commands are the owner's settings here (settings.ts, check.ts), and nothing
 * from the office can change them.
 */

import { API, ENDED, MAX_OUTPUT, MAX_WAIT_SECONDS, type ComputerInfo, type Job, type JobUpdate, type Me, type Work } from '@wstack/front-door/protocol.ts'
import { listChats, openIn, readChat, Started, turn } from './chats.ts'
import { Check, type Verdict } from './check.ts'
import { folderOf, run, upTo, type Running } from './run.ts'
import { home, type Entry, type Key, type Settings } from './settings.ts'

export type DaemonOptions = {
  key: Key
  settings: Settings
  check?: Check
  paused: () => boolean
  record: (entry: Entry) => void
  /** Where the conversations started from here are remembered. */
  startedFile: string
  /** Whether a conversation is open somewhere (chats.ts), or a stand-in in tests. */
  openIn?: typeof openIn
  log?: (line: string) => void
  version?: string
  /** How often output is sent, and the pause switch looked at (shorter in tests). */
  beatMs?: number
}

export class Refused extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export async function door<T>(key: Key, method: string, path: string, body?: unknown, seconds = 30, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, seconds * 1000)
  signal?.addEventListener('abort', abort)
  try {
    if (signal?.aborted) abort()
    const r = await fetch(`${key.url}/${API}/computer${path}`, {
      method,
      headers: { authorization: `Bearer ${key.key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    })
    const text = await r.text()
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      throw new Refused(`${key.url} answered ${r.status} with something that isn't the front door's`, r.status === 200 ? 502 : r.status)
    }
    if (!r.ok) throw new Refused((data as { error?: string }).error ?? `the door answered ${r.status}`, r.status)
    return data as T
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export const whoAmI = (key: Key) => door<Me>(key, 'GET', '/me')

/** The most output in one update: what the door takes at once, however much of it needs escaping. */
const PART = 100_000

const handed = (job: Job) => (job.approved ? `${job.id} allowed` : job.id)

type Going = { job: Job; stopped: string | null; running: Running | null; chat?: string }

export class Daemon {
  private going = new Map<string, Going>()
  /** Jobs seen lately, ended ones too: the office hands one out until it hears about it. One that an admin allowed comes a second time. */
  private seen = new Set<string>()
  private stopping = new AbortController()
  private beat: ReturnType<typeof setInterval> | null = null
  private paused: boolean
  private readonly check: Check
  private readonly log: (line: string) => void
  private readonly projects: Record<string, string>
  private readonly started: Started

  constructor(private readonly o: DaemonOptions) {
    this.check = o.check ?? new Check(o.settings.check ?? {})
    this.log = o.log ?? (() => {})
    this.paused = o.paused()
    this.started = new Started(o.startedFile)
    this.projects = Object.fromEntries(Object.entries(o.settings.projects ?? {}).map(([name, path]) => [name, home(path)]))
  }

  private hello(started: boolean): Promise<unknown> {
    const info: ComputerInfo & { started?: boolean } = { version: this.o.version ?? '', projects: Object.keys(this.projects), paused: this.paused, ...(started ? { started } : {}) }
    return door(this.o.key, 'POST', '/hello', info)
  }

  /** Works until stop(). Whatever goes wrong with the door is tried again, less often as it lasts. */
  async work(): Promise<void> {
    this.beat = setInterval(() => this.look(), this.o.beatMs ?? 1000)
    let greeted = false
    let started = true
    let wait = 1000
    let told = ''
    while (!this.stopping.signal.aborted) {
      try {
        if (!greeted) {
          await this.hello(started)
          greeted = true
          started = false
          this.log(`at ${this.o.key.url}${this.paused ? ', paused' : ''}`)
        }
        const work = await door<Work>(this.o.key, 'GET', `/work?timeout=${MAX_WAIT_SECONDS}`, undefined, MAX_WAIT_SECONDS + 15, this.stopping.signal)
        wait = 1000
        told = ''
        const news = work.jobs.filter(job => !this.seen.has(handed(job)))
        for (const job of news) this.take(job)
        for (const id of work.stop) this.end(id, 'the agent stopped it')
        // handed again what it has already: a moment, for what it says about them to arrive
        if (!news.length && (work.jobs.length || work.stop.length)) await this.sleep(1000)
      } catch (e) {
        if (this.stopping.signal.aborted) break
        // the office has forgotten this computer, or never heard of it
        if (e instanceof Refused && e.status === 409 && greeted) {
          greeted = false
          continue
        }
        const why = e instanceof Error ? e.message : String(e)
        if (why !== told) this.log(`${why}; trying again`)
        told = why
        await this.sleep(wait)
        wait = Math.min(wait * 2, 30_000)
      }
    }
  }

  /** Ends what runs, says so, and stops asking. */
  async stop(): Promise<void> {
    if (this.beat) clearInterval(this.beat)
    this.stopping.abort()
    for (const id of this.going.keys()) this.end(id, 'the daemon was stopped')
    const end = Date.now() + 8000
    while (this.going.size && Date.now() < end) await new Promise(r => setTimeout(r, 50))
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        this.stopping.signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.stopping.signal.addEventListener('abort', done)
    })
  }

  /** The owner's switch: paused, nothing new runs and what runs is ended. */
  private look(): void {
    const paused = this.o.paused()
    if (paused === this.paused) return
    this.paused = paused
    this.log(paused ? 'paused' : 'resumed')
    if (paused) for (const id of this.going.keys()) this.end(id, 'the owner paused this computer')
    void this.hello(false).catch(e => this.log(`could not say so to the office: ${e instanceof Error ? e.message : e}`))
  }

  private end(id: string, why: string): void {
    const g = this.going.get(id)
    if (!g || g.stopped) return
    g.stopped = why
    g.running?.stop(why)
  }

  private take(job: Job): void {
    this.seen.add(handed(job))
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!)
    const going: Going = { job, stopped: null, running: null }
    this.going.set(job.id, going)
    void this.do(going)
      .catch(e => this.log(`${job.id}: ${e instanceof Error ? e.message : e}`))
      .finally(() => this.going.delete(job.id))
  }

  private note(job: Job, event: Entry['event'], more: Partial<Entry> = {}): void {
    try {
      this.o.record({ at: new Date().toISOString(), job: job.id, kind: job.kind, agent: job.agent.id, project: job.project, command: job.command, ...(job.chat ? { chat: job.chat } : {}), ...(job.reason ? { reason: job.reason } : {}), event, ...more })
    } catch (e) {
      this.log(`the log can't be written: ${e instanceof Error ? e.message : e}`)
    }
  }

  private async do(going: Going): Promise<void> {
    const { job } = going
    this.note(job, 'asked')
    this.log(`${job.agent.name} asks for ${job.id} (${job.kind}) in ${job.project}: ${job.command.split('\n')[0]!.slice(0, 200)}`)
    const refuse = async (why: string, by?: string, unsure?: boolean) => {
      this.note(job, 'refused', { why: unsure ? `not sure: ${why}` : why, ...(by ? { by } : {}) })
      this.log(`${job.id} ${unsure ? 'not run, the check is not sure' : 'refused'}: ${why}`)
      await this.say(job.id, { status: 'refused', why, ...(unsure ? { unsure } : {}) })
    }
    const agents = this.o.settings.agents ?? []
    if (!agents.includes('*') && !agents.includes(job.agent.id)) return refuse(`its owner hasn't let ${job.agent.name} (${job.agent.id}) work here`, 'agents')
    if (this.paused) return refuse('its owner paused it')
    let folder: string
    try {
      folder = folderOf(job.project, this.projects)
    } catch (e) {
      return refuse((e as Error).message)
    }
    // said first: it is this daemon's now, and isn't handed out again
    if (await this.say(job.id, { status: 'checking' })) return this.note(job, 'ended', { why: 'the office had given it up before it was checked' })
    if (job.kind !== 'run') {
      const no = await this.chatRefused(going, folder)
      if (no) return refuse(no, 'chats')
      if (job.kind !== 'chat') return this.lookUp(going, folder)
    }
    const verdict: Omit<Verdict, 'by'> & { by: string } = job.kind === 'chat' ? { run: true, by: 'chats', why: 'auto mode checks what is done in it' } : await this.check.decide(job, folder)
    if (!verdict.run) return refuse(verdict.why, verdict.by, verdict.unsure)
    // stopped or paused while the check was thinking
    if (going.stopped) {
      this.note(job, 'ended', { why: going.stopped })
      await this.say(job.id, { status: 'stopped', why: going.stopped })
      return
    }
    this.note(job, 'runs', { why: verdict.why, by: verdict.by })
    this.log(`${job.id} runs (${verdict.by}): ${verdict.why}`)

    let output = ''
    let sent = 0
    const add = (text: string) => (output += text)
    going.running =
      job.kind === 'chat'
        ? turn(job, folder, this.o.settings.check ?? {}, upTo(MAX_OUTPUT, add), chat => {
            going.chat = chat
            this.started.add(chat, job.agent.id, job.project)
          })
        : run(job.command, folder, job.timeout, add)
    let over = false
    const ended = going.running.ended.then(e => ((over = true), e))
    let told: string | undefined = 'nothing yet'
    // its output, as it comes: sent again from the same place until the office has it
    while (!over) {
      if (told !== going.chat || output.length > sent) {
        const part = output.slice(sent, sent + PART)
        const { chat } = going
        try {
          const { ended: gone } = await this.tell(job.id, { status: 'running', output: part, at: sent, ...(chat ? { chat } : {}) })
          sent += part.length
          told = chat
          // the office gave this one up (it was out of reach for a while): nobody waits for it
          if (gone) this.end(job.id, 'the office had given it up')
        } catch (e) {
          if (e instanceof Refused && e.status === 404) this.end(job.id, 'the office no longer knows it')
        }
      }
      await Promise.race([ended, new Promise(r => setTimeout(r, this.o.beatMs ?? 500))])
    }
    const result = await ended
    this.note(job, 'ended', { ...(going.chat ? { chat: going.chat } : {}), ...(result.exit === undefined ? {} : { exit: result.exit }), ...(result.why ? { why: result.why } : {}), output: output.length })
    this.log(`${job.id} ${result.why ?? `ended with ${result.exit}`}`)
    while (output.length - sent > PART) {
      if (await this.say(job.id, { status: 'running', output: output.slice(sent, sent + PART), at: sent })) return
      sent += PART
    }
    const status = result.stopped ? 'stopped' : result.exit === undefined ? 'failed' : 'done'
    await this.say(job.id, { status, output: output.slice(sent), at: sent, ...(going.chat ? { chat: going.chat } : {}), ...(result.exit === undefined ? {} : { exit: result.exit }), ...(result.why ? { why: result.why } : {}) })
  }

  /** Why this conversation isn't the agent's to use, if it isn't. */
  private async chatRefused(going: Going, folder: string): Promise<string | null> {
    const { job } = going
    const setting = this.o.settings.chats ?? 'off'
    if (setting === 'off') return "its owner hasn't turned conversations on"
    const id = job.chat
    if (!id) return null
    if (setting !== 'all' && !this.started.has(id)) return `${id} wasn't started from the office, and its owner keeps the others to themselves`
    if (!listChats(folder).some(c => c.id === id)) return `no conversation ${id} in ${job.project}`
    if (job.kind !== 'chat') return null
    // two turns at once would write over each other
    if ([...this.going.values()].some(g => g !== going && g.job.kind === 'chat' && (g.chat ?? g.job.chat) === id)) return `${id} is in the middle of a turn: wait for it, then write`
    going.chat = id
    try {
      return (await (this.o.openIn ?? openIn)(id)) ? `${id} is open on the computer just now, and writing into it from here could lose what its owner says there. Ask them, or start another` : null
    } catch (e) {
      return (e as Error).message
    }
  }

  /** The list of conversations, or the end of one. */
  private async lookUp({ job }: Going, folder: string): Promise<void> {
    let update: JobUpdate
    try {
      const all = this.o.settings.chats === 'all'
      const output =
        job.kind === 'read'
          ? readChat(folder, job.chat!)
          : listChats(folder).filter(c => all || this.started.has(c.id)).slice(0, 50).map(c => `${c.id}  ${new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')} UTC  ${c.title}\n`).join('')
      update = { status: 'done', output: output.slice(-PART), at: 0, exit: 0 }
    } catch (e) {
      update = { status: 'failed', why: (e as Error).message }
    }
    this.note(job, 'ended', { ...(update.why ? { why: update.why } : { exit: 0 }) })
    await this.say(job.id, update)
  }

  private tell(id: string, update: JobUpdate): Promise<{ ended: boolean }> {
    return door(this.o.key, 'POST', `/jobs/${id}`, update)
  }

  /**
   * Says it until the office has heard it: a laptop's network comes and goes, and a job nobody hears
   * about would be waited for. True when the office had given the job up meanwhile.
   */
  private async say(id: string, update: JobUpdate): Promise<boolean> {
    for (let wait = 500; ; wait = Math.min(wait * 2, 15_000)) {
      try {
        return (await this.tell(id, update)).ended && !ENDED.includes(update.status)
      } catch (e) {
        if (e instanceof Refused && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 401) throw e
        if (this.stopping.signal.aborted) throw e
        await new Promise(r => setTimeout(r, wait))
      }
    }
  }
}
