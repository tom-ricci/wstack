/**
 * wstack: the office's command. Admin verbs go through the admin's kubeconfig (admin.ts); ask,
 * wait, inbox, show and door … go through the front door with a key (door.ts), for agents outside
 * the office, each on lines of its own to the office's agents. daemon … is for the owner of a computer
 * that agents may work on (daemon.ts), and on … for the office's agents that do (on.ts).
 *
 * Bundled into one file for Node 18+ (bun build --target=node): the front door hands it out, and
 * the Nix package runs it.
 */

import { admin, kubectl, prompt, Failure, Usage, type Admin, type Flags } from './admin.ts'
import { HELP as DAEMON_HELP, main as daemon } from './daemon.ts'
import { HELP as DOOR_HELP, main as door } from './door.ts'
import { HELP as ON_HELP, main as on } from './on.ts'

export const HELP = `wstack: the agentic office's command

for admins, through your kubeconfig (kubectl on PATH):
  wstack status                              every agent: its pod, its link, its session, what it has open
  wstack logs <id> [-f] [--lines <n>]        an agent's log (100 lines if not said)
  wstack say <id> "<text>" [--from <name>]   a message to an agent's session (a local one, from "admin")
  wstack restart <id>                        restart it: it finishes its turn and hands off first
  wstack fresh <id> [--reason <why>]         start it afresh, with a new conversation
  wstack stop <id>|all, wstack start <id>|all
  wstack login <id> [--console]              sign its Claude Code in: a link, then the code its page shows
  wstack pair <id>                           a code that pairs another device with a Codex agent's Remote Control
  wstack desktop <id>                        a link that opens its desktop, for an hour
  wstack signing-keys                        each agent's public signing key, as allowed_signers lines
  wstack restore <id> --from <date> [--yes]  put an agent's home back from a backup (it is stopped meanwhile)
  wstack restore <id> --list                 the backups there are of it
  wstack lines [<line>]                      the lines with agents outside the office, or one of them
  wstack door keys add <name> | list | revoke <name>
                                             the front door's keys: one per caller, its name the caller's.
                                             With --computer, a computer's, for its wstack daemon

  -n/--namespace <ns> (else WSTACK_NAMESPACE, else wstack), --context <kube context>, --json

through the front door, with a key (an agent outside the office, on a line to one inside):
  wstack ask | wait | inbox | show ...       see wstack door help
  wstack door authenticate|whoami|agents ...

on your own computer, to let the office's agents run commands there by your rules:
  wstack daemon [authenticate|status|pause|resume|log]
                                             see wstack daemon help

for the office's agents, on such a computer:
  wstack on [<computer> run ...]             see wstack on help
`

const DOOR_VERBS = new Set(['ask', 'wait', 'show', 'inbox'])
const ADMIN_VERBS = new Set(['status', 'restart', 'fresh', 'stop', 'start', 'logs', 'say', 'login', 'pair', 'desktop', 'signing-keys', 'restore', 'lines'])

/** Splits argv into words and flags: --x=y, --x y for the flags that take a value, -n y, -f, --x. */
export function parse(argv: string[]): { words: string[]; flags: Flags } {
  const takesValue = new Set(['namespace', 'context', 'lines', 'from', 'reason'])
  const short: Record<string, string> = { n: 'namespace', f: 'f' }
  const words: string[] = []
  const flags: Flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      words.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const [name, value] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined]
      if (value !== undefined) flags[name] = value
      else if (takesValue.has(name) && i + 1 < argv.length) flags[name] = argv[++i]!
      else flags[name] = true
    } else if (/^-[a-z]$/.test(arg) && short[arg[1]!]) {
      const name = short[arg[1]!]!
      if (takesValue.has(name) && i + 1 < argv.length) flags[name] = argv[++i]!
      else flags[name] = true
    } else words.push(arg)
  }
  return { words, flags }
}

export type Deps = { kube?: Admin['kube']; ask?: Admin['ask']; print?: (line: string) => void }

export async function main(argv: string[], deps: Deps = {}): Promise<number> {
  const print = deps.print ?? (s => console.log(s))
  const [verb, ...rest] = argv
  if (verb === undefined || verb === 'help' || verb === '--help' || verb === '-h') {
    print({ door: DOOR_HELP, daemon: DAEMON_HELP, on: ON_HELP }[rest[0] ?? ''] ?? HELP)
    return verb === undefined ? 2 : 0
  }
  if (DOOR_VERBS.has(verb)) return door(argv, print)
  if (verb === 'daemon') return daemon(rest, print)
  if (verb === 'on') return on(rest)
  // the door's keys are an admin's, through kubectl: the rest of door is a caller's, with its key
  const keys = verb === 'door' && rest[0] === 'keys'
  if (verb === 'door' && !keys) return door(rest.length ? rest : ['help'], print)
  try {
    if (!ADMIN_VERBS.has(verb) && !keys) throw new Usage(`no command ${JSON.stringify(verb)}; wstack help lists them`)
    const { words, flags } = parse(keys ? rest.slice(1) : rest)
    const namespace = typeof flags.namespace === 'string' ? flags.namespace : process.env.WSTACK_NAMESPACE || 'wstack'
    return await admin(
      {
        kube: deps.kube ?? kubectl(),
        namespace,
        ...(typeof flags.context === 'string' ? { context: flags.context } : {}),
        print,
        ask: deps.ask ?? prompt,
      },
      keys ? 'keys' : verb,
      words,
      flags,
    )
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`usage: ${e.message}`)
      return 2
    }
    if (e instanceof Failure) {
      console.error(`wstack: ${e.message}`)
      return e.code
    }
    throw e
  }
}
