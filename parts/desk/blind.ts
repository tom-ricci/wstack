/**
 * Blind runs, the caller's side (see parts/blind): the desk gives its agent the tools to start,
 * watch and stop blind research runs, and serves the runs' gateway on its pod's address.
 *
 * - blind_research starts a batch: one run per prompt (or n copies of one), each with a token of
 *   its own, on the agent's own harness, model and effort unless the call names others. The runs
 *   are kept in the state folder (blind/runs.json), so a desk that restarts still knows them and
 *   their reports still land. The post office starts each as a pod (link call `blind`).
 * - The gateway (parts/blind/gateway.ts) answers only runs in flight, puts this agent's own login
 *   in place of their tokens, and takes their reports: each lands in ~/blind/<batch>/<n>.md, with
 *   the transcript beside it as <n>.jsonl, and the agent hears of it in a local message.
 * - blind_status lists the agent's runs; blind_stop stops a run or a batch.
 *
 * Nothing limits how many run or for how long: the agent manages its own runs.
 */

import { randomBytes } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { ToolDef, ToolResult } from '@wstack/common/types.ts'
import { blindGateway, type BlindHarness, type BlindRun, type CodexAuth } from '../blind/gateway.ts'

type Run = BlindRun & { token: string; endedAt?: number }

export type BlindOptions = {
  stateDir: string
  /** Where reports land: <home>/blind/<batch>/. */
  home: string
  harness: BlindHarness
  /** This agent's own model, effort and fast mode: a run's unless the call names others. */
  defaults: { model?: string; effort?: string; fast?: boolean }
  /** The post office: start these runs as pods (they reach the gateway at this address), or stop them. */
  office: { start(runs: { id: string; token: string }[], gateway: string): Promise<void>; stop(ids: string[]): Promise<void> }
  /** Where the runs reach the gateway: http://<pod address>:<port>. */
  gatewayUrl: string
  /** The office's tools as this agent has them, and calling one with its answer untouched (files and all). */
  tools: { list(): unknown[]; call(name: string, args: Record<string, unknown> | undefined): Promise<unknown> }
  usage(): string | null
  /** Tell the agent something (a local message from wstack). */
  tell(text: string): void
  log(line: string): void
  /** Where the logins are (tests give their own). */
  claudeCredentials?: string
  codexAuth?: string
  now?: () => number
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })
const ended = (r: Run) => r.state === 'done' || r.state === 'failed' || r.state === 'stopped'

export const BLIND_TOOL_DEFS: ToolDef[] = [
  {
    name: 'blind_research',
    description:
      'Start blind research runs: each is a fresh agent of your own kind (your harness, and your model and effort unless you name others) that knows nothing but the prompt you give it. ' +
      'It has no memory, none of your files, no /shared, no office tools but web_read, no coworkers, and no idea whose account it runs on; it has the public internet, a shell and every tool of its harness. ' +
      'Give a prompt (with n for several runs of it) or prompts (one run each). Returns at once with the batch id; each report lands in ~/blind/<batch>/<n>.md (its transcript beside it as <n>.jsonl) and you get a local message as each finishes. ' +
      'Runs spend your usage and have no time limit: watch them with blind_status and stop them with blind_stop.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The task, complete in itself: the run knows nothing else.' },
        n: { type: 'number', description: 'How many runs of prompt (default 1).' },
        prompts: { type: 'array', items: { type: 'string' }, description: 'One run per prompt, instead of prompt.' },
        model: { type: 'string', description: 'A model other than your own.' },
        effort: { type: 'string', description: 'An effort level other than your own.' },
      },
    },
  },
  {
    name: 'blind_status',
    description: 'Your blind research runs: each one\'s state, age, tokens and report. batch: only that batch.',
    inputSchema: { type: 'object', properties: { batch: { type: 'string' } } },
  },
  {
    name: 'blind_stop',
    description: 'Stop a blind research run (run: its id) or a whole batch (batch). Its pod goes; whatever it had not reported is lost.',
    inputSchema: { type: 'object', properties: { run: { type: 'string' }, batch: { type: 'string' } } },
  },
]
export const BLIND_TOOLS = new Set(BLIND_TOOL_DEFS.map(t => t.name))

export class BlindDesk {
  private readonly runs = new Map<string, Run>()
  private readonly file: string
  private readonly now: () => number
  /** The gateway's request handler, to serve on the pod's address. */
  readonly fetch: (req: Request) => Promise<Response>

  constructor(private readonly o: BlindOptions) {
    this.now = o.now ?? Date.now
    mkdirSync(join(o.stateDir, 'blind'), { recursive: true })
    this.file = join(o.stateDir, 'blind', 'runs.json')
    try {
      for (const r of JSON.parse(readFileSync(this.file, 'utf8')) as Run[]) this.runs.set(r.id, r)
    } catch {}
    const creds = o.claudeCredentials ?? join(o.home, '.claude', '.credentials.json')
    const codexAuth = o.codexAuth ?? join(process.env.CODEX_HOME ?? join(o.home, '.codex'), 'auth.json')
    this.fetch = blindGateway({
      runFor: token => [...this.runs.values()].find(r => r.token === token && !ended(r)),
      claudeToken: () => (JSON.parse(readFileSync(creds, 'utf8')) as { claudeAiOauth: { accessToken: string } }).claudeAiOauth.accessToken,
      codexAuth: () => (JSON.parse(readFileSync(codexAuth, 'utf8')) as { tokens: CodexAuth }).tokens,
      tools: o.tools,
      usage: o.usage,
      report: (run, report, transcript, error) => this.report(run as Run, report, transcript, error),
      log: o.log,
    })
  }

  private save(): void {
    // a run ended over a week ago is forgotten (its report stays on disk)
    const cutoff = this.now() - 7 * 86_400_000
    for (const [id, r] of this.runs) if (ended(r) && (r.endedAt ?? 0) < cutoff) this.runs.delete(id)
    writeFileSync(this.file, JSON.stringify([...this.runs.values()]), { mode: 0o600 })
  }

  private dir(batch: string): string {
    return join(this.o.home, 'blind', batch)
  }

  private batchOf(batch: string): Run[] {
    return [...this.runs.values()].filter(r => r.batch === batch).sort((a, b) => a.n - b.n)
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    try {
      if (name === 'blind_research') return await this.research(args)
      if (name === 'blind_status') return this.status(args.batch as string | undefined)
      if (name === 'blind_stop') return await this.stop(args.run as string | undefined, args.batch as string | undefined)
      return text(`No tool ${name}`, true)
    } catch (e) {
      return text(`${name} failed: ${e instanceof Error ? e.message : String(e)}`, true)
    }
  }

  private async research(args: Record<string, unknown>): Promise<ToolResult> {
    const prompts = Array.isArray(args.prompts)
      ? (args.prompts as unknown[]).map(String).filter(p => p.trim())
      : typeof args.prompt === 'string' && args.prompt.trim()
        ? Array.from({ length: Math.max(1, Math.floor(Number(args.n ?? 1)) || 1) }, () => args.prompt as string)
        : []
    if (!prompts.length) return text('Give a prompt (and n), or prompts.', true)
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13)
    const batch = `b-${stamp}-${randomBytes(2).toString('hex')}`
    const model = typeof args.model === 'string' && args.model ? args.model : this.o.defaults.model
    const effort = typeof args.effort === 'string' && args.effort ? args.effort : this.o.defaults.effort
    const runs: Run[] = prompts.map((prompt, i) => ({
      id: `${batch}-${i + 1}`,
      batch,
      n: i + 1,
      prompt,
      harness: this.o.harness,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(this.o.defaults.fast ? { fast: true } : {}),
      startedAt: this.now(),
      state: 'starting',
      tokens: { input: 0, output: 0 },
      token: randomBytes(24).toString('base64url'),
    }))
    for (const r of runs) this.runs.set(r.id, r)
    mkdirSync(this.dir(batch), { recursive: true })
    this.save()
    try {
      await this.o.office.start(runs.map(r => ({ id: r.id, token: r.token })), this.o.gatewayUrl)
    } catch (e) {
      for (const r of runs) Object.assign(r, { state: 'failed', error: `could not start: ${e instanceof Error ? e.message : e}`, endedAt: this.now() })
      this.save()
      throw e
    }
    this.o.log(`blind: started ${batch} (${runs.length} run${runs.length === 1 ? '' : 's'})`)
    return text(
      `Started blind batch ${batch}: ${runs.length} run${runs.length === 1 ? '' : 's'} (${this.o.harness}${model ? `, ${model}` : ''}${effort ? ` at ${effort}` : ''}). ` +
        `Reports land in ~/blind/${batch}/<n>.md, transcripts beside them; you get a local message as each finishes.`,
    )
  }

  private status(batch?: string): ToolResult {
    const runs = [...this.runs.values()].filter(r => !batch || r.batch === batch).sort((a, b) => a.startedAt - b.startedAt || a.n - b.n)
    if (!runs.length) return text(batch ? `No runs in ${batch}.` : 'No blind runs.')
    const age = (r: Run) => `${Math.round(((r.endedAt ?? this.now()) - r.startedAt) / 60_000)} min`
    const lines = runs.map(r => {
      const where = r.state === 'done' || r.state === 'failed' ? ` -> ~/blind/${r.batch}/${r.n}.md` : ''
      return `${r.id}: ${r.state}${r.error ? ` (${r.error})` : ''}, ${age(r)}, ${r.tokens.input} in / ${r.tokens.output} out${where}`
    })
    return text(lines.join('\n'))
  }

  private async stop(run?: string, batch?: string): Promise<ToolResult> {
    const runs = [...this.runs.values()].filter(r => !ended(r) && (run ? r.id === run : batch ? r.batch === batch : false))
    if (!run && !batch) return text('Name a run or a batch.', true)
    if (!runs.length) return text('Nothing running there.')
    await this.o.office.stop(runs.map(r => r.id))
    for (const r of runs) Object.assign(r, { state: 'stopped', endedAt: this.now() })
    this.save()
    return text(`Stopped ${runs.map(r => r.id).join(', ')}.`)
  }

  /** A run's report came back: it lands on disk, and the agent hears of it. */
  private async report(run: Run, report: string, transcript: string, error?: string): Promise<void> {
    const dir = this.dir(run.batch)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${run.n}.md`)
    writeFileSync(path, report || `(no report: ${error ?? 'the run wrote none'})\n`)
    writeFileSync(join(dir, `${run.n}.jsonl`), transcript)
    Object.assign(run, { state: error ? 'failed' : 'done', endedAt: this.now() }, error ? { error } : {})
    this.save()
    const batch = this.batchOf(run.batch)
    const done = batch.filter(ended).length
    this.o.log(`blind: ${run.id} ${run.state}`)
    this.o.tell(
      `Blind run ${run.id} ${error ? `ended without a proper report (${error})` : 'finished'}: ~/blind/${run.batch}/${run.n}.md. ` +
        (done === batch.length ? `That's all ${batch.length} of batch ${run.batch}.` : `${done} of ${batch.length} in batch ${run.batch} done.`),
    )
  }

  /** The runs still going, as the post office may need to know after it restarts. */
  inFlight(): string[] {
    return [...this.runs.values()].filter(r => !ended(r)).map(r => r.id)
  }

  /** Whether a report file exists for this run (for tests and the CLI). */
  reported(id: string): boolean {
    const r = this.runs.get(id)
    return !!r && existsSync(join(this.dir(r.batch), `${r.n}.md`))
  }
}
