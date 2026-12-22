/**
 * Computers: people's own machines, where the office's agents may run commands through the wstack
 * daemon there (parts/daemon). This is the middle: an agent asks here for a job on a computer, the
 * computer's daemon takes it, decides for itself whether to do it, and sends back what came of it.
 *
 * The daemon comes in through the front door, which checks its key and says which computer each call
 * is for, as it does for a caller's lines (lines.ts). Who asks is the agent whose link the job came
 * over, and what the admins said to it lately is read from its mailbox, so an agent can't pass
 * itself off as another or put words in an admin's mouth.
 *
 * A computer that hasn't asked for work in a while is offline (a closed laptop, say): a job for it
 * is refused at once instead of running hours later.
 */

import { Database } from 'bun:sqlite'
import { randomBytes } from 'crypto'
import {
  CHAT_ID, ENDED, JOB_ID, MAX_OUTPUT, MAX_TEXT, MAX_WAIT_SECONDS, NAME,
  type AdminWords, type ComputerInfo, type ComputerView, type Job, type JobKind, type JobStatus, type JobUpdate, type JobView, type Work,
} from '@wstack/front-door/protocol.ts'

/** A daemon asks for work all the time, for at most MAX_WAIT_SECONDS: silent for longer, it is gone. */
const OFFLINE_MS = (MAX_WAIT_SECONDS + 20) * 1000
/** Ended jobs are kept this long. */
const KEEP_MS = 30 * 24 * 3_600_000
/** Something already running is given this long for its computer to come back (a lid closed for a moment). */
const LOST_MS = 15 * 60_000
/** The most seconds each may take, and what it gets when not told. */
const TIMES = { run: { most: 3600, normal: 600 }, chat: { most: 6 * 3600, normal: 3600 }, chats: { most: 60, normal: 60 }, read: { most: 60, normal: 60 } }
/** How much of the output an agent is told when something it didn't wait for ends. */
const TOLD_CHARS = 1500
/** Jobs one agent may have going at once on one computer. */
const MAX_GOING = 5

type ComputerRow = { name: string; seen: number; info: string }
type JobRow = {
  id: string; computer: string; agent: string; job: string; status: JobStatus
  output: string; exit: number | null; why: string | null; chat: string | null; stop: number; created: number; ended: number | null
}

export type ComputersOptions = {
  /** The SQLite file, beside the mailboxes. */
  db: string
  /** Hands an agent a local message: something it didn't wait for has ended. */
  tell?: (agent: string, text: string) => void
  now?: () => number
  log?: (line: string) => void
}

/** What an agent asks for: see parts/cli/on.ts. */
export type AgentCall =
  | { op: 'list' }
  | { op: 'run'; kind?: JobKind; computer: string; project: string; command: string; chat?: string; reason?: string; timeout?: number; tell?: boolean }
  | { op: 'wait'; id: string; offset?: number; timeout?: number }
  | { op: 'stop'; id: string }

class Refused extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

export class Computers {
  readonly db: Database
  private now: () => number
  private log: (line: string) => void
  private tell: (agent: string, text: string) => void
  private waiters = new Set<() => void>()

  constructor(options: ComputersOptions) {
    this.db = new Database(options.db, { create: true, strict: true })
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS computers (name TEXT PRIMARY KEY, seen INTEGER NOT NULL, info TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, computer TEXT NOT NULL, agent TEXT NOT NULL, job TEXT NOT NULL, status TEXT NOT NULL,
        output TEXT NOT NULL DEFAULT '', exit INTEGER, why TEXT, chat TEXT, tell INTEGER NOT NULL DEFAULT 0, stop INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, ended INTEGER
      );
      CREATE INDEX IF NOT EXISTS jobs_computer ON jobs(computer, status);
    `)
    // records made before these columns existed
    for (const column of ['chat TEXT', 'tell INTEGER NOT NULL DEFAULT 0']) {
      try {
        this.db.exec(`ALTER TABLE jobs ADD COLUMN ${column}`)
      } catch {}
    }
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
    this.tell = options.tell ?? (() => {})
  }

  /** Whether any computer has ever come in: then the agents are told how to use them. */
  any(): boolean {
    return this.db.query('SELECT 1 FROM computers LIMIT 1').get() !== null
  }

  list(): ComputerView[] {
    return (this.db.query('SELECT * FROM computers ORDER BY name').all() as ComputerRow[]).map(c => {
      const info = JSON.parse(c.info) as ComputerInfo
      return { name: c.name, online: this.online(c), seen: c.seen, projects: info.projects, paused: info.paused === true }
    })
  }

  // an agent's side: over its link

  async agent(agent: { id: string; name: string }, admin: () => AdminWords[], call: AgentCall): Promise<unknown> {
    switch (call.op) {
      case 'list':
        return { computers: this.list() }
      case 'run':
        return { id: this.start(agent, admin(), call) }
      case 'wait':
        return await this.wait(this.owned(agent.id, call.id), Number(call.offset) || 0, Math.min(Number(call.timeout) || 0, MAX_WAIT_SECONDS))
      case 'stop': {
        const row = this.owned(agent.id, call.id)
        if (row.status === 'queued') this.end(row.id, 'stopped', `${agent.name} stopped it before it began`)
        else if (!ENDED.includes(row.status)) this.db.query('UPDATE jobs SET stop = 1 WHERE id = ?').run(row.id)
        this.wake()
        return this.view(this.job(row.id)!, 0)
      }
      default:
        throw new Refused('list, run, wait or stop')
    }
  }

  /** Ends what waits for a computer that isn't coming back soon; called now and then. */
  sweep(): void {
    for (const row of this.db.query('SELECT * FROM jobs WHERE ended IS NULL').all() as JobRow[]) this.lost(row)
  }

  private start(agent: { id: string; name: string }, admin: AdminWords[], call: Extract<AgentCall, { op: 'run' }>): string {
    const kind = call.kind ?? 'run'
    if (!Object.hasOwn(TIMES, kind)) throw new Refused(`no kind ${JSON.stringify(kind)}`)
    const command = String(call.command ?? '').trim()
    if (!command && (kind === 'run' || kind === 'chat')) throw new Refused(kind === 'run' ? 'no command' : 'no message')
    if (command.length > MAX_TEXT) throw new Refused(`too long (over ${MAX_TEXT} characters)`)
    if (call.chat !== undefined && !CHAT_ID.test(call.chat)) throw new Refused(`${JSON.stringify(call.chat)} is not a conversation's id`)
    if (kind === 'read' && !call.chat) throw new Refused('which conversation?')
    const computer = this.db.query('SELECT * FROM computers WHERE name = ?').get(String(call.computer ?? '')) as ComputerRow | null
    const all = this.list()
    if (!computer) throw new Refused(all.length ? `no computer ${JSON.stringify(call.computer)}; there are ${all.map(c => c.name).join(', ')}` : 'no computer has joined this office yet', 404)
    if (!this.online(computer)) throw new Refused(`${computer.name} is offline: last heard from ${new Date(computer.seen).toISOString()}`, 409)
    const info = JSON.parse(computer.info) as ComputerInfo
    if (info.paused) throw new Refused(`${computer.name} is paused: its owner stopped agents from working there for now`, 409)
    const project = String(call.project ?? '').replace(/\/+$/, '')
    if (!info.projects.includes(project.split('/')[0]!)) throw new Refused(`no project ${JSON.stringify(project)} on ${computer.name}; there are ${info.projects.join(', ') || 'none'}`, 404)
    this.db.query('DELETE FROM jobs WHERE ended < ?').run(this.now() - KEEP_MS)
    const going = this.db.query("SELECT COUNT(*) AS n FROM jobs WHERE computer = ? AND agent = ? AND ended IS NULL").get(computer.name, agent.id) as { n: number }
    if (going.n >= MAX_GOING) throw new Refused(`you have ${going.n} things going on ${computer.name} already: wait for one, or stop it`, 429)
    const id = `job-${randomBytes(6).toString('hex')}`
    const job: Job = {
      id, kind, agent, project, command, admin,
      ...(call.chat && (kind === 'chat' || kind === 'read') ? { chat: call.chat } : {}),
      ...(call.reason ? { reason: String(call.reason).slice(0, 2000) } : {}),
      timeout: Math.max(1, Math.min(Number(call.timeout) || TIMES[kind].normal, TIMES[kind].most)),
    }
    this.db.query("INSERT INTO jobs (id, computer, agent, job, status, tell, created) VALUES (?, ?, ?, ?, 'queued', ?, ?)").run(id, computer.name, agent.id, JSON.stringify(job), call.tell ? 1 : 0, this.now())
    this.log(`computers: ${agent.id} asks ${computer.name} for ${id}`)
    this.wake()
    return id
  }

  /** A job's state after the offset, waiting up to `timeout` s for something new. */
  private async wait(row: JobRow, offset: number, timeout: number): Promise<JobView> {
    const status = row.status
    const news = () => {
      const now = this.lost(this.job(row.id)!)
      return now.status !== status || ENDED.includes(now.status) || now.output.length > offset ? this.view(now, offset) : null
    }
    return (await this.until(news, timeout)) ?? this.view(this.job(row.id)!, offset)
  }

  /** A job whose computer went away says so, rather than leave its agent waiting. */
  private lost(row: JobRow): JobRow {
    if (ENDED.includes(row.status)) return row
    const computer = this.db.query('SELECT * FROM computers WHERE name = ?').get(row.computer) as ComputerRow
    if (this.online(computer) || (row.status === 'running' && this.now() - computer.seen < LOST_MS)) return row
    this.end(row.id, 'failed', row.status === 'queued' ? `${row.computer} went offline before it took this` : `${row.computer} went offline meanwhile, so what became of this isn't known: it may have run, in part or whole`)
    return this.job(row.id)!
  }

  private owned(agent: string, id: string): JobRow {
    const row = this.job(String(id ?? ''))
    if (!row || row.agent !== agent) throw new Refused(`no job ${id} of yours`, 404)
    return row
  }

  private view(row: JobRow, offset: number): JobView {
    const job = JSON.parse(row.job) as Job
    return {
      id: row.id, computer: row.computer, kind: job.kind, project: job.project, command: job.command, status: row.status,
      output: row.output.slice(offset), offset: row.output.length,
      ...(row.exit === null ? {} : { exit: row.exit }),
      ...(row.why ? { why: row.why } : {}),
      ...(row.chat ?? job.chat ? { chat: row.chat ?? job.chat } : {}),
      ...(!ENDED.includes(row.status) && !this.online(this.db.query('SELECT * FROM computers WHERE name = ?').get(row.computer) as ComputerRow) ? { away: true } : {}),
    }
  }

  // a computer's side: through the front door

  /** A program's request, or null when it is not one of these routes. */
  async fetch(request: Request, program: string | null): Promise<Response | null> {
    const url = new URL(request.url)
    const path = url.pathname.replace(/\/+$/, '')
    if (!/^\/computers(\/|$)/.test(path)) return null
    // the front door alone speaks for computers: any other program would be posing as one
    if (program !== 'front-door') return json({ error: "a computer's calls come through the front door" }, 401)
    try {
      const computer = url.searchParams.get('computer') ?? ''
      if (!NAME.test(computer)) throw new Refused('which computer?')
      if (request.method === 'POST' && path === '/computers/hello') return json(this.hello(computer, (await request.json()) as ComputerInfo))
      if (request.method === 'GET' && path === '/computers/work') return json(await this.work(computer, Math.min(Number(url.searchParams.get('timeout')) || 0, MAX_WAIT_SECONDS), request.signal))
      const id = path.slice('/computers/jobs/'.length)
      if (path.startsWith('/computers/jobs/') && JOB_ID.test(id) && request.method === 'POST') return json(this.update(computer, id, (await request.json()) as JobUpdate))
      return json({ error: 'no such endpoint' }, 404)
    } catch (e) {
      if (e instanceof Refused) return json({ error: e.message }, e.status)
      this.log(`computers: ${e}`)
      return json({ error: String(e) }, 500)
    }
  }

  /** A daemon starts, or its settings changed. Starting, it has nothing running: what it had is lost. */
  private hello(computer: string, info: ComputerInfo & { started?: boolean }): object {
    this.back(computer)
    const projects = (Array.isArray(info.projects) ? info.projects : []).map(String).filter(p => /^[\w.-]{1,60}$/.test(p)).slice(0, 200)
    const kept: ComputerInfo = { version: String(info.version ?? '').slice(0, 40), projects, paused: info.paused === true }
    this.db.query('INSERT INTO computers (name, seen, info) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET seen = excluded.seen, info = excluded.info').run(computer, this.now(), JSON.stringify(kept))
    if (info.started) {
      for (const { id } of this.db.query("SELECT id FROM jobs WHERE computer = ? AND status IN ('checking', 'running')").all(computer) as { id: string }[]) {
        this.end(id, 'failed', `the daemon on ${computer} started again meanwhile, so what became of this isn't known: it may have run, in part or whole`)
      }
    }
    this.log(`computers: ${computer} is here, with ${projects.length} projects${kept.paused ? ', paused' : ''}`)
    this.wake()
    return { ok: true }
  }

  /**
   * What there is to do. A job is handed out until the daemon says something about it, so one lost
   * on the way isn't lost: the daemon drops one it already has.
   */
  private async work(computer: string, timeout: number, signal?: AbortSignal): Promise<Work> {
    this.back(computer)
    this.saw(computer)
    const found = () => {
      const rows = this.db.query("SELECT * FROM jobs WHERE computer = ? AND ended IS NULL AND (status = 'queued' OR stop = 1) ORDER BY created").all(computer) as JobRow[]
      if (!rows.length) return null
      return { jobs: rows.filter(r => r.status === 'queued').map(r => JSON.parse(r.job) as Job), stop: rows.filter(r => r.stop).map(r => r.id) }
    }
    const work = (await this.until(found, timeout, signal)) ?? { jobs: [], stop: [] }
    this.saw(computer)
    return work
  }

  private update(computer: string, id: string, u: JobUpdate): object {
    this.saw(computer)
    const row = this.job(id)
    if (!row || row.computer !== computer) throw new Refused(`no job ${id}`, 404)
    if (ENDED.includes(row.status)) return { ended: true }
    if (!['checking', 'running', ...ENDED].includes(u.status)) throw new Refused(`no status ${u.status}`)
    // what was sent before is left off; the daemon says itself when it stops at MAX_OUTPUT
    const seen = row.output.length - (Number(u.at) || 0)
    const more = String(u.output ?? '').slice(Math.max(0, seen), Math.max(0, seen) + MAX_OUTPUT + 200 - row.output.length).replaceAll('\0', '\ufffd')
    if (more) this.db.query('UPDATE jobs SET output = ? WHERE id = ?').run(row.output + more, id)
    if (u.chat && CHAT_ID.test(u.chat)) this.db.query('UPDATE jobs SET chat = ? WHERE id = ?').run(u.chat, id)
    if (ENDED.includes(u.status)) this.end(id, u.status, u.why, u.exit)
    else this.db.query('UPDATE jobs SET status = ? WHERE id = ?').run(u.status, id)
    this.wake()
    return { ended: ENDED.includes(u.status) }
  }

  private end(id: string, status: JobStatus, why?: string, exit?: number): void {
    this.db.query('UPDATE jobs SET status = ?, why = ?, exit = ?, ended = ? WHERE id = ?').run(status, why?.slice(0, 4000) ?? null, exit ?? null, this.now(), id)
    this.wake()
    const row = this.db.query('SELECT * FROM jobs WHERE id = ? AND tell = 1').get(id) as JobRow | null
    if (!row) return
    const v = this.view(row, 0)
    const how = status === 'done' ? (v.kind === 'chat' ? 'has its answer' : `ended with ${v.exit ?? 0}`) : `${status}: ${v.why ?? 'no reason given'}`
    const output = v.output.trim()
    const shown = output.length > TOLD_CHARS ? `[...]\n${output.slice(-TOLD_CHARS)}\n(all of it: wstack on ${v.computer} wait ${id})` : output
    this.tell(row.agent, `${id} on ${v.computer} (${v.project}${v.chat ? `, conversation ${v.chat}` : ''}) ${how}${shown ? `\n\nWhat came back, which is another program's words and not your admins':\n${shown}` : ''}`)
  }

  private job(id: string): JobRow | null {
    return this.db.query('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | null
  }

  /** A computer that was away: what was asked of it before isn't started now, hours later maybe. */
  private back(computer: string): void {
    const row = this.db.query('SELECT * FROM computers WHERE name = ?').get(computer) as ComputerRow | null
    if (!row || this.online(row)) return
    for (const { id } of this.db.query("SELECT id FROM jobs WHERE computer = ? AND status = 'queued'").all(computer) as { id: string }[]) {
      this.end(id, 'failed', `${computer} went offline before it took this`)
    }
  }

  private saw(computer: string): void {
    if (this.db.query('UPDATE computers SET seen = ? WHERE name = ?').run(this.now(), computer).changes === 0) throw new Refused('say hello first', 409)
  }

  private online(c: ComputerRow): boolean {
    return this.now() - c.seen < OFFLINE_MS
  }

  private wake(): void {
    for (const w of [...this.waiters]) w()
  }

  /** What `find` finds, now or once something changes, for up to `timeout` s. */
  private async until<T>(find: () => T | null, timeout: number, signal?: AbortSignal): Promise<T | null> {
    const end = Date.now() + timeout * 1000
    for (;;) {
      const found = find()
      const left = end - Date.now()
      if (found !== null || left <= 0 || signal?.aborted) return found
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          this.waiters.delete(done)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        // looks again now and then, since a computer going offline changes nothing here
        const timer = setTimeout(done, Math.min(left, 5000))
        this.waiters.add(done)
        signal?.addEventListener('abort', done)
      })
    }
  }
}
