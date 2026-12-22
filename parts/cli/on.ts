/**
 * `wstack on`: an agent of the office works on a person's own computer (parts/daemon). It asks its
 * desk, over the socket on its machine, and the desk passes it on over the agent's link: that is how
 * the office knows who asks. Node 18+, as the rest of the CLI.
 */

import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ENDED, MAX_WAIT_SECONDS, type ComputerView, type JobView } from '@wstack/front-door/protocol.ts'
import type { AgentCall } from '@wstack/post-office/computers.ts'

export const HELP = `work on a person's own computer, where its owner lets you (for the office's agents)

  wstack on                                   the computers, whether they are on, and their projects
  wstack on <computer> run -C <project>[/<folder>] [--reason "<why>"] [--timeout <s>] -- <command>
                                              run a command there; its output and its exit code are yours
  wstack on <computer> wait <job>             go on waiting for one (you were cut off, or --detach)
  wstack on <computer> stop <job>             end one

  The command: one word is a line for bash ('cd x && make | tail'), several are a command and its
  arguments, as they are. It has no input and no terminal, and ends after --timeout (600 s if not
  said, at most 3600). --detach prints the job and doesn't wait.

  The computer decides, by its owner's rules: say what the command is for with --reason. A refusal
  (exit 126) is the owner's: ask them rather than look for another way. 125: it couldn't be run or
  the computer went away; 124: it was stopped, or took too long.
`

type Send = (call: AgentCall) => Promise<unknown>

/** Asks this agent's desk (parts/desk/host.ts). */
export const desk: Send = call =>
  new Promise((resolve, reject) => {
    const socketPath = join(process.env.WSTACK_STATE_DIR || join(process.env.HOME || homedir(), '.local/state/wstack'), 'host.sock')
    const req = request({ socketPath, path: '/computers', method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', d => (text += d))
      res.on('end', () => {
        try {
          const answer = JSON.parse(text) as { error?: string }
          if (res.statusCode === 200) resolve(answer)
          else reject(new Error(answer.error ?? `the desk answered ${res.statusCode}`))
        } catch {
          reject(new Error(`the desk answered ${res.statusCode}: ${text.slice(0, 200)}`))
        }
      })
    })
    req.on('error', e => reject(new Error(`no desk on this machine (${e.message}): wstack on is for the office's agents`)))
    req.end(JSON.stringify(call))
  })

/** A word as bash reads it back. */
const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)
export const commandOf = (words: string[]) => (words.length === 1 ? words[0]! : words.map(quote).join(' '))

const EXIT: Partial<Record<JobView['status'], number>> = { refused: 126, failed: 125, stopped: 124 }
class Usage extends Error {}

export type Io = { send?: Send; out?: (text: string) => void; note?: (line: string) => void }

export async function main(argv: string[], io: Io = {}): Promise<number> {
  const send = io.send ?? desk
  const out = io.out ?? ((text: string) => void process.stdout.write(text))
  const note = io.note ?? ((line: string) => console.error(`wstack: ${line}`))
  const split = argv.indexOf('--')
  const before = split < 0 ? [...argv] : argv.slice(0, split)
  const after = split < 0 ? [] : argv.slice(split + 1)
  const words: string[] = []
  const flags: Record<string, string | true> = {}

  /** Shows a job's output as it comes, until it ends: its own exit code, or one that says why it has none. */
  const follow = async (id: string, computer: string): Promise<number> => {
    let offset = 0
    let failures = 0
    for (;;) {
      let job: JobView
      try {
        job = (await send({ op: 'wait', id, offset, timeout: MAX_WAIT_SECONDS })) as JobView
        failures = 0
      } catch (e) {
        // the link to the office may be down for a moment; the command goes on
        if (++failures > 5 || /^no (job|desk)/.test((e as Error).message)) throw e
        await new Promise(r => setTimeout(r, 2000))
        continue
      }
      if (job.output) out(job.output)
      offset = job.offset
      if (!ENDED.includes(job.status)) continue
      if (job.status === 'done') return job.exit ?? 0
      note(`${computer} ${{ refused: 'refused', failed: 'failed', stopped: 'stopped it' }[job.status as 'refused' | 'failed' | 'stopped']}: ${job.why ?? 'it did not say why'}`)
      return EXIT[job.status] ?? 1
    }
  }

  try {
    for (let i = 0; i < before.length; i++) {
      const arg = before[i]!
      const [, long, value] = /^--([a-z]+)(?:=(.*))?$/s.exec(arg) ?? []
      const name = arg === '-C' ? 'project' : long
      if (!name) words.push(arg)
      else if (name === 'json' || name === 'detach') flags[name] = true
      else if (name === 'project' || name === 'reason' || name === 'timeout') {
        const v = value ?? before[++i]
        if (v === undefined) throw new Usage(`${arg} needs a value`)
        flags[name] = v
      } else throw new Usage(`no option ${arg}; wstack on help lists them`)
    }
    const [computer, verb, ...rest] = words
    if (computer === 'help') return out(HELP), 0
    if (!computer || !verb) {
      const { computers } = (await send({ op: 'list' })) as { computers: ComputerView[] }
      const shown = computer ? computers.filter(c => c.name === computer) : computers
      if (flags.json) out(JSON.stringify(shown, null, 2) + '\n')
      else if (!shown.length) out(computer ? `no computer ${JSON.stringify(computer)} here\n` : 'no computer has joined this office yet\n')
      else out(shown.map(c => `${c.name}  ${c.paused ? 'paused by its owner' : c.online ? 'on' : `off since ${new Date(c.seen).toISOString().slice(0, 16).replace('T', ' ')} UTC`}  ${c.projects.join(', ') || 'no projects'}`).join('\n') + '\n')
      return computer && !shown.length ? 1 : 0
    }
    switch (verb) {
      case 'run': {
        const command = commandOf(after)
        if (rest.length || !after.length || !command.trim() || typeof flags.project !== 'string') throw new Usage(`wstack on ${computer} run -C <project> [--reason "<why>"] -- <command>`)
        const timeout = flags.timeout === undefined ? undefined : Number(flags.timeout)
        if (timeout !== undefined && !(timeout > 0)) throw new Usage('--timeout takes a number of seconds')
        const { id } = (await send({
          op: 'run', computer, project: flags.project, command,
          ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
          ...(timeout ? { timeout } : {}),
        })) as { id: string }
        if (flags.detach) return out(`${id}\n`), 0
        // before anything else: whoever is cut off while waiting can pick it up again
        note(`${id} on ${computer}`)
        return await follow(id, computer)
      }
      case 'wait':
        if (rest.length !== 1) throw new Usage(`wstack on ${computer} wait <job>`)
        return await follow(rest[0]!, computer)
      case 'stop': {
        if (rest.length !== 1) throw new Usage(`wstack on ${computer} stop <job>`)
        const job = (await send({ op: 'stop', id: rest[0]! })) as JobView
        out(ENDED.includes(job.status) ? `${job.id}: ${job.status}\n` : `${job.id}: ${computer} is told to end it\n`)
        return 0
      }
      default:
        throw new Usage(`no command ${JSON.stringify(verb)}; wstack on help lists them`)
    }
  } catch (e) {
    if (e instanceof Usage) return note(`usage: ${e.message}`), 2
    note(e instanceof Error ? e.message : String(e))
    return 125
  }
}
