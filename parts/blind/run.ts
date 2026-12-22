#!/usr/bin/env bun
/**
 * A blind run: one research task, done by a regular agent session that knows nothing but the task.
 * It runs in a pod of its own (the chart's blind Job) with an empty home, and reaches nothing of
 * the office but its caller's gateway (gateway.ts): no login, no files, no /shared, no post
 * office, no coworkers. Everything else an agent has, it has: the same harness and driver (Claude
 * Code through the Agent SDK, or Codex through its app-server), every tool, bypass permissions,
 * the public internet, handoffs, and the office's tools that carry no identity (web_read).
 *
 *   WSTACK_BLIND_GATEWAY=http://<caller>:<port> WSTACK_BLIND_TOKEN=<run token> wstack-blind-run
 *
 * The process is a supervisor: it fetches the task, sets up the harness to reach the model only
 * through the gateway, and runs the session in a child process (`--session`). A child that hands
 * off exits with RESTART and a fresh one starts from the note, as an agent's container does. When
 * the session ends, the supervisor sends the report (~/report.md, which the agent is asked to
 * write) and the transcript back through the gateway, and exits: the Job is done.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { claude } from '../desk/claude.ts'
import { codexHarness } from '../desk/codex/codex.ts'
import type { Harness, HarnessSession } from '../desk/harness.ts'
import { Handoff } from '../desk/handoff.ts'
import { SessionHost } from '../desk/session-host.ts'
import type { BlindRun } from './gateway.ts'

/** A child's exit code that asks for a fresh session (a handoff was written). */
export const RESTART = 75
/** How many times a turn that failed (not for usage) is tried again before the run gives up. */
const RETRIES = 3

const GATEWAY = (process.env.WSTACK_BLIND_GATEWAY ?? '').replace(/\/+$/, '')
const TOKEN = process.env.WSTACK_BLIND_TOKEN ?? ''
const HOME = process.env.HOME ?? '/home/claude'
const stateDir = process.env.WSTACK_STATE_DIR ?? join(HOME, '.local', 'state', 'wstack')
const REPORT = join(HOME, 'report.md')
const TASK = join(HOME, 'task.md')
const RUN_FILE = join(stateDir, 'blind-run.json')

const log = (line: string) => process.stderr.write(`wstack blind: ${line}\n`)

/** A call to the gateway, as this run. */
async function gateway(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${TOKEN}`)
  const response = await fetch(GATEWAY + path, { ...init, headers })
  if (!response.ok) throw new Error(`the gateway answered ${response.status} to ${path}`)
  return response
}

/** The office's instructions for its tools, without the office: only what a blind run gets. */
const TOOLS_INSTRUCTIONS =
  'web_read reads a public web page your own fetch or curl could not (blocked, a captcha or Cloudflare check, a page JavaScript builds): ' +
  'it renders the page in a browser and returns it as Markdown, and saves the whole page as a file. Each page costs a credit, so try your own fetch first; ' +
  'not for pages behind a login, private addresses, or URLs with a token in them.'

/** The first message of the run: the task, and how the run ends. */
export function intro(prompt: string, usage: string | null): string {
  return [
    'You are working on your own on the task below. Nobody will answer questions while you work: where something is unclear, decide for yourself and say in your report what you assumed.',
    `When you are done, write your full answer to ${REPORT}, then end your turn. Your turn ending is the end of this work, so wait for any subagents or background jobs you start before you end it. That file is all that comes back from this work, so make it complete and self-contained: put your findings, your sources (with links) and how sure you are in it, not only a pointer to other files. The task is also in ${TASK}.`,
    ...(usage ? [`Usage of the plan you run on: ${usage}.`] : []),
    '',
    prompt,
  ].join('\n')
}

/** The harness's setup: it reaches the model only through the gateway, with the run token as its key. */
function harnessEnv(run: BlindRun): Record<string, string> {
  const env: Record<string, string> = { WSTACK_STATE_DIR: stateDir, WSTACK_HARNESS: run.harness }
  if (run.fast) env.WSTACK_FAST = '1'
  if (run.harness === 'claude') {
    env.ANTHROPIC_BASE_URL = GATEWAY
    env.ANTHROPIC_API_KEY = TOKEN
    if (run.model) env.ANTHROPIC_MODEL = run.model
    if (run.effort) env.CLAUDE_CODE_EFFORT_LEVEL = run.effort
    return env
  }
  env.WSTACK_BLIND_TOKEN = TOKEN
  if (run.model) env.WSTACK_CODEX_MODEL = run.model
  if (run.effort) env.WSTACK_CODEX_EFFORT = run.effort
  const codexHome = process.env.CODEX_HOME ?? join(HOME, '.codex')
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(join(codexHome, 'config.toml'), codexConfig(GATEWAY, HOME))
  return env
}

/**
 * Codex's config for a blind run (the image's /etc/codex is hidden in the pod): the gateway as its
 * only model provider, the tools and hooks the desk's Codex sessions have, and nothing of the office.
 */
export function codexConfig(gatewayUrl: string, home: string): string {
  return `check_for_update_on_startup = false
model_provider = "blind"

[model_providers.blind]
name = "blind"
base_url = "${gatewayUrl}/backend-api/codex"
wire_api = "responses"
env_key = "WSTACK_BLIND_TOKEN"
requires_openai_auth = false
supports_websockets = false

[mcp_servers.tools]
command = "wstack-codex-tools"
env_vars = ["WSTACK_STATE_DIR", "PATH", "HOME"]
default_tools_approval_mode = "approve"
required = true
startup_timeout_sec = 30
tool_timeout_sec = 600

[[hooks.PostToolUse]]
matcher = "Bash"
[[hooks.PostToolUse.hooks]]
type = "command"
command = "wstack-codex-hook post-tool-use"
timeout = 30

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "wstack-codex-hook stop"
timeout = 30

[projects."${home}"]
trust_level = "trusted"
`
}

/** The session's transcript: the harness's own logs, oldest first, as one JSON Lines file. */
export function transcript(harness: string, home = HOME): string {
  const root = harness === 'codex' ? join(process.env.CODEX_HOME ?? join(home, '.codex'), 'sessions') : join(home, '.claude', 'projects')
  const files: string[] = []
  const walk = (dir: string) => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.jsonl')) files.push(path)
    }
  }
  walk(root)
  files.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
  return files.map(f => readFileSync(f, 'utf8').trimEnd()).filter(Boolean).join('\n') + (files.length ? '\n' : '')
}

/** A tool's answer with the files it brought (web_read's page) saved here, and named at the end. */
function keep(result: { content?: { type: string; text?: string }[]; files?: { name: string; data: string }[]; isError?: boolean }) {
  if (!result.files?.length) return result
  const { files, ...rest } = result
  const dir = join(HOME, 'pages')
  mkdirSync(dir, { recursive: true })
  const paths = files.map((f, i) => {
    const path = join(dir, `${Date.now()}-${i}-${f.name.replace(/[^\w.-]/g, '_') || 'file'}`)
    writeFileSync(path, Buffer.from(f.data, 'base64'))
    return path
  })
  return { ...rest, content: [...(rest.content ?? []), { type: 'text', text: `saved:\n${paths.map(p => '  ' + p).join('\n')}` }] }
}

async function usageText(): Promise<string | null> {
  try {
    return ((await (await gateway('/blind/usage')).json()) as { usage: string | null }).usage
  } catch (e) {
    log(`usage: ${e}`)
    return null
  }
}

/** The supervisor: the task, the harness's setup, sessions until one ends the run, the report. */
async function supervise(): Promise<void> {
  if (!GATEWAY || !TOKEN) {
    log('WSTACK_BLIND_GATEWAY and WSTACK_BLIND_TOKEN are needed')
    process.exit(2)
  }
  mkdirSync(stateDir, { recursive: true })
  const run = (await (await gateway('/blind/run')).json()) as BlindRun
  log(`run ${run.id}: ${run.harness}${run.model ? ` ${run.model}` : ''}${run.effort ? ` at ${run.effort}` : ''}`)
  writeFileSync(RUN_FILE, JSON.stringify(run))
  writeFileSync(TASK, run.prompt)
  const env = { ...process.env, ...harnessEnv(run) }

  let error = ''
  for (let started = 0; ; started++) {
    const child = Bun.spawn([process.execPath, import.meta.path, '--session'], { env, stdio: ['ignore', 'inherit', 'inherit'] })
    const code = await child.exited
    if (code === RESTART) {
      log(`handed off; session ${started + 2} starts from the note`)
      continue
    }
    if (code !== 0) error = `the session ended with exit code ${code}`
    break
  }

  const report = existsSync(REPORT) ? readFileSync(REPORT, 'utf8') : ''
  if (!report.trim() && !error) error = 'the run ended without writing a report'
  const form = new FormData()
  // as a file: a plain field's line ends would become CRLF
  form.set('report', new Blob([report]), 'report.md')
  form.set('transcript', new Blob([transcript(run.harness)]), 'transcript.jsonl')
  if (error) form.set('error', error)
  // the caller's desk may be restarting: try for a while before giving up
  for (let attempt = 1; ; attempt++) {
    try {
      await gateway('/blind/report', { method: 'POST', body: form })
      log(`report sent${error ? ` (${error})` : ''}`)
      return
    } catch (e) {
      if (attempt >= 30) throw e
      log(`could not send the report (${e}); trying again in a minute`)
      await Bun.sleep(60_000)
    }
  }
}

/** One session: the task (or the latest handoff), until a turn ends with the report written. */
async function session(): Promise<void> {
  const run = JSON.parse(readFileSync(RUN_FILE, 'utf8')) as BlindRun
  const harness: Harness =
    run.harness === 'codex' ? codexHarness({ stateDir, model: run.model, effort: run.effort, fast: run.fast }) : claude
  const facts = new Map<string, string>()
  const host = new SessionHost({ getFact: k => facts.get(k) ?? null, setFact: (k, v) => void facts.set(k, v) }, log)
  const tools = ((await (await gateway('/blind/tools')).json()) as { tools: unknown[] }).tools
  let current: HarnessSession | null = null
  let restarting = false

  const handoff = new Handoff(
    { stateDir },
    {
      send: text => void host.send(text, 'handoff'),
      interrupt: () => host.interrupt(current),
      restart: reason => {
        log(`restarting: ${reason}`)
        restarting = true
        // closing it usually ends its events, and the process with them (below)
        current?.close()
        setTimeout(() => process.exit(RESTART), 10_000)
      },
      log,
    },
  )

  let reminded = 0
  current = harness.start({
    cwd: HOME,
    input: host.input(),
    tools: {
      server: 'tools',
      instructions: TOOLS_INSTRUCTIONS,
      list: () => tools,
      call: async (name, args) => {
        try {
          return keep(await (await gateway('/blind/tools/call', { method: 'POST', body: JSON.stringify({ name, arguments: args }) })).json())
        } catch (e) {
          return { isError: true, content: [{ type: 'text', text: `${name} failed: ${e instanceof Error ? e.message : String(e)}` }] }
        }
      },
    },
    resume: false,
    permissions: 'bypass',
    handoffs: true,
    // nobody is there to ask: everything is allowed, and a question for a person is turned back
    canUseTool: async (toolName, input) =>
      toolName === 'AskUserQuestion'
        ? { behavior: 'deny', message: 'Nobody is there to answer. Decide for yourself, and say in your report what you assumed.' }
        : { behavior: 'allow', updatedInput: input },
    // the turn can't end the run without a report (twice at most: then it ends with what there is)
    onStop: async () => {
      if (handoff.pending || existsSync(REPORT) || reminded >= 2) return {}
      reminded++
      return { decision: 'block', reason: `Write your full answer to ${REPORT} before you end your turn: it is all that comes back from this work.` }
    },
    onCompacted: () => handoff.onCompacted(),
    log,
  })

  const notice = handoff.startNotice()
  const usage = await usageText()
  host.send(
    notice
      ? `${notice}\n\nYour task is in ${TASK}; when it's done, write your full answer to ${REPORT} and end your turn.${usage ? `\nUsage of the plan you run on: ${usage}.` : ''}`
      : intro(run.prompt, usage),
    'task',
  )

  let failures = 0
  let checking = false
  for await (const event of current.events) {
    if (event.type === 'log') {
      log(event.line)
      continue
    }
    if (event.type !== 'step') host.event(event)
    if (event.type === 'turn-end') {
      handoff.onTurnEnd(event)
      if (handoff.pending) continue
      // out of usage: the session host holds the task until the plan resets, then hands it in again
      if (host.limitedUntil > Date.now()) continue
      if (!event.ok) {
        if (++failures > RETRIES) {
          log(`the turn failed ${failures} times (${event.error}); giving up`)
          current.close()
          process.exit(1)
        }
        host.send(`Your last turn failed (${(event.error ?? 'an error').slice(0, 200)}). Carry on with the task.`, 'retry')
        continue
      }
      log('the turn ended: the run is done')
      current.close()
      process.exit(0)
    }
    if (event.type === 'step' && !checking) {
      checking = true
      void current
        .contextUsage()
        .then(u => handoff.onUsage(u.totalTokens, u.maxTokens, host.probe().status === 'busy'))
        .catch(e => log(`handoff: could not read the context usage (${e})`))
        .finally(() => (checking = false))
    }
  }
  log('the session ended')
  process.exit(restarting ? RESTART : 0)
}

if (import.meta.main) {
  if (process.argv.includes('--session')) await session()
  else await supervise()
}
