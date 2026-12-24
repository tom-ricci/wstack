/**
 * The admin verbs of the wstack CLI. Whoever holds a kubeconfig for the office's namespace is its
 * admin, so these go through kubectl and nothing else:
 *
 * - what the manager does (status, restart, fresh, stop, start, say, login, pair, desktop, signing-keys)
 *   is asked of its admin socket, by running admin-call.ts in the manager's container (kubectl exec):
 *   no port is opened for it and no secret is needed
 * - an agent's log is its pod's (kubectl logs)
 * - a restore is the backup program's: `wstack-backup restore <id> --from <date>` in the backup
 *   Deployment's container (see README.md)
 *
 * Runs on Node 18+ as well as Bun: kubectl is a child process.
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/** kubectl, or a fake in tests. */
export type Kube = {
  /** Runs kubectl with these arguments: its output captured, or (inherit) passed straight through. */
  run(args: string[], options?: { inherit?: boolean }): Promise<{ code: number; stdout: string; stderr: string }>
}

export function kubectl(bin = process.env.WSTACK_KUBECTL || 'kubectl'): Kube {
  return {
    run: (args, options = {}) =>
      new Promise(resolve => {
        const child = spawn(bin, args, { stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout?.on('data', d => (stdout += d))
        child.stderr?.on('data', d => (stderr += d))
        child.on('error', e => resolve({ code: 127, stdout, stderr: `could not run ${bin}: ${e.message}` }))
        child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }))
      }),
  }
}

/** Asks the person at the terminal; empty when there is none. */
export async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return await new Promise<string>(resolve => {
      rl.question(question, resolve)
      rl.on('close', () => resolve(''))
    })
  } finally {
    rl.close()
  }
}

export class Failure extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message)
  }
}
export class Usage extends Error {}

export type Admin = {
  kube: Kube
  namespace: string
  context?: string
  print: (line: string) => void
  ask: (question: string) => Promise<string>
}

/** Where the manager keeps wstack, and its admin socket (the chart's). */
const ADMIN_CALL = ['bun', '/opt/wstack/parts/post-office/admin-call.ts']
/** The backup program's command in its container, and where it runs. */
export const BACKUP = { deployment: 'deploy/backup', container: 'backup', command: 'wstack-backup' }
/** The front door program's keys command in its container (parts/front-door/frontdoor.ts). */
export const DOOR = { deployment: 'deploy/front-door', container: 'front-door', command: ['bun', '/opt/wstack/parts/front-door/frontdoor.ts', 'keys'] }

type LineMessage = { from: 'caller' | 'agent'; author: string; text: string; at: number; outcome?: string }
type LineView = { id: string; caller: string; agentName: string; created: number; status: string; messages: LineMessage[] }

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

export function lineText(line: LineView): string {
  const head = `${line.id}: ${line.caller} and ${line.agentName}, ${line.status}, opened ${stamp(line.created)}`
  const body = line.messages.map(m => `[${stamp(m.at)}] ${m.author}${m.outcome && m.outcome !== 'seen' ? ` (${m.outcome})` : ''}:\n${m.text}`)
  return [head, ...body].join('\n\n')
}

const where = (a: Admin) => [...(a.context ? ['--context', a.context] : []), '-n', a.namespace]

/** Asks the manager's admin socket, through kubectl exec. */
export async function office<T = any>(a: Admin, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const args = [...where(a), 'exec', 'deploy/manager', '-c', 'manager', '--', ...ADMIN_CALL, method, path, ...(body === undefined ? [] : [JSON.stringify(body)])]
  const r = await a.kube.run(args)
  let data: any
  try {
    data = JSON.parse(r.stdout)
  } catch {
    throw new Failure((r.stderr || r.stdout).trim() || `kubectl exec failed (${r.code})`)
  }
  if (r.code !== 0) throw new Failure(String(data?.error || r.stderr.trim() || 'the manager answered with an error'))
  return data as T
}

type Status = { id: string; name: string; running: boolean; lastReport: { event: string; at: number } | null; freshStarts: number; loginExpiresAt?: number; mailbox?: { linked: boolean; parked: boolean; open: number; session: string | null } }

function ago(at: number, now: number): string {
  const s = Math.round((now - at) / 1000)
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`
}

/** The agents as a table. */
export function statusTable(status: Status[], now = Date.now()): string {
  const rows = [
    ['ID', 'NAME', 'POD', 'LINK', 'SESSION', 'OPEN', 'NOTES'],
    ...status.map(s => [
      s.id,
      s.name,
      s.running ? 'running' : 'stopped',
      s.mailbox ? (s.mailbox.parked ? 'parked' : s.mailbox.linked ? 'up' : 'down') : '-',
      s.mailbox?.session ?? '-',
      s.mailbox ? String(s.mailbox.open) : '-',
      [s.lastReport ? `${s.lastReport.event} ${ago(s.lastReport.at, now)}` : '', s.freshStarts ? `${s.freshStarts} fresh this hour` : '', s.loginExpiresAt ? `login ${s.loginExpiresAt > now ? 'until' : 'ran out'} ${new Date(s.loginExpiresAt).toISOString().slice(0, 10)}` : ''].filter(Boolean).join(', '),
    ]),
  ]
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map(r => r[i]!.length)))
  return rows.map(r => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n')
}

const AGENT = /^[a-z0-9]([-a-z0-9]{0,62}[a-z0-9])?$/

/** A code for pairing a device with a Codex agent's Remote Control, or why there is none (the manager's pairing). */
type Pairing = { code?: string; expiresAt?: number; device?: string; off?: string; error?: string }

/** A pairing code, as the admin is shown it (or why there's none yet). */
function pairingText(id: string, name: string, p: Pairing): string {
  if (!p.code) return `Remote Control: no pairing code yet (${p.error ?? p.off ?? 'none given'}). Once ${id} has started again, wstack pair ${id} makes one.`
  const until = p.expiresAt ? ` (it works until ${new Date(p.expiresAt).toLocaleTimeString()})` : ''
  return `To control ${name} from your phone, enter this pairing code in the ChatGPT app${until}:\n\n  ${p.code}\n\nIt shows there as "${p.device || name}". The pairing lasts; wstack pair ${id} makes a code for another device.`
}

/** A sign-in that worked: the restart it needs, and a Codex agent's pairing code for Remote Control. */
function signedIn(id: string, r: { message?: string; pairing?: Pairing }): string {
  const done = `${id} is signed in (${r.message}). Its session uses the new login once it starts again: wstack restart ${id}`
  return r.pairing ? `${done}\n\n${pairingText(id, id, r.pairing)}` : done
}

function agentId(words: string[], usage: string, all = false): string {
  const id = words[0]
  if (!id || (!AGENT.test(id) && !(all && id === 'all'))) throw new Usage(usage)
  return id
}

export type Flags = Record<string, string | true>

/** One admin verb. */
export async function admin(a: Admin, verb: string, words: string[], flags: Flags): Promise<number> {
  const json = flags.json === true
  const show = (data: unknown, text: string) => a.print(json ? JSON.stringify(data, null, 2) : text)
  switch (verb) {
    case 'status': {
      const status = await office<Status[]>(a, 'GET', '/status')
      show(status, status.length ? statusTable(status) : 'no agents')
      return 0
    }

    case 'restart':
    case 'fresh':
    case 'stop':
    case 'start': {
      const all = verb === 'stop' || verb === 'start'
      const id = agentId(words, `wstack ${verb} <id>${all ? ' | all' : ''}${verb === 'fresh' ? ' [--reason <why>]' : ''}`, all)
      if (id === 'all') {
        const r = await office<{ action: string; stopped?: string[] }>(a, 'POST', `/${verb}-all`)
        show(r, r.stopped ? `${r.action}: ${r.stopped.join(', ') || 'none'}` : r.action)
        return 0
      }
      const reason = typeof flags.reason === 'string' ? flags.reason : undefined
      const r = await office<{ action: string }>(a, 'POST', `/${verb}`, { agent: id, ...(reason ? { reason } : {}) })
      show(r, `${id}: ${r.action}`)
      return r.action === 'unknown agent' ? 1 : 0
    }

    case 'logs': {
      const id = agentId(words, 'wstack logs <id> [-f] [--lines <n>]')
      const lines = typeof flags.lines === 'string' ? flags.lines : '100'
      if (!/^\d+$/.test(lines)) throw new Usage('--lines takes a number')
      const follow = flags.f === true || flags.follow === true
      const r = await a.kube.run([...where(a), 'logs', `agent-${id}-0`, '-c', 'agent', '--tail', lines, ...(follow ? ['-f'] : [])], { inherit: true })
      return r.code === 0 ? 0 : 1
    }

    case 'say': {
      const id = agentId(words, 'wstack say <id> "<text>" [--from <name>]')
      const text = words.slice(1).join(' ').trim()
      if (!text) throw new Usage('wstack say <id> "<text>" [--from <name>]')
      const from = typeof flags.from === 'string' ? flags.from : 'admin'
      const r = await office<{ action: string; seq?: number; delivered?: boolean }>(a, 'POST', '/tell', { agent: id, text, from })
      if (r.seq === undefined) throw new Failure(`${id}: ${r.action}`)
      show(r, `sent to ${id} as #${r.seq}${r.delivered ? '' : ' (kept until the agent is back)'}`)
      return 0
    }

    case 'login': {
      const id = agentId(words, 'wstack login <id> [--console]')
      const started = await office<{ action: string; name?: string; url?: string; code?: string }>(a, 'POST', '/login', { agent: id, console: flags.console === true })
      if (!started.url) throw new Failure(`${id}: ${started.action}`)
      // Codex: the code is typed on the page, and the agent waits for that
      if (started.code) {
        a.print(`Open this link and sign in with the ChatGPT account ${started.name ?? id} should use:\n\n  ${started.url}\n\nThen enter this code there: ${started.code} (it expires in fifteen minutes).`)
        for (;;) {
          const answer = (await a.ask('press enter once you have entered it (q to stop): ')).trim()
          if (answer === 'q') throw new Failure('stopped; the sign-in on the agent gives up by itself')
          const r = await office<{ action: string; ok?: boolean; message?: string; pairing?: Pairing }>(a, 'POST', '/login/code', { agent: id, code: '' })
          if (r.ok) {
            a.print(signedIn(id, r))
            return 0
          }
          a.print(`${id}: ${r.message ?? r.action}`)
          if (!/try again/.test(r.message ?? '')) return 1
        }
      }
      a.print(`Open this link and sign in with the account ${started.name ?? id} should use:\n\n  ${started.url}\n\nThe page then shows a code. The sign-in waits ten minutes for it.`)
      for (let tries = 0; tries < 3; tries++) {
        const code = (await a.ask('code: ')).trim()
        if (!code) throw new Failure('no code given; the sign-in on the agent gives up by itself')
        const r = await office<{ action: string; ok?: boolean; message?: string; pairing?: Pairing }>(a, 'POST', '/login/code', { agent: id, code })
        if (r.ok) {
          a.print(signedIn(id, r))
          return 0
        }
        a.print(`${id}: ${r.message ?? r.action}`)
        if (!/try the code again/.test(r.message ?? '')) return 1
      }
      return 1
    }

    case 'pair': {
      const id = agentId(words, 'wstack pair <id>')
      const r = await office<{ action: string; name?: string } & Pairing>(a, 'POST', '/remote-control/pair', { agent: id })
      if (!r.code) throw new Failure(`${id}: ${r.action}`)
      show(r, pairingText(id, r.name ?? id, r))
      return 0
    }

    case 'desktop': {
      const id = agentId(words, 'wstack desktop <id>')
      const r = await office<{ action: string; name?: string; url?: string; expiresAt?: number }>(a, 'POST', '/desktop', { agent: id })
      if (!r.url) throw new Failure(`${id}: ${r.action}`)
      const until = r.expiresAt ? ` until ${new Date(r.expiresAt).toLocaleTimeString()}` : ''
      show(r, `This opens ${r.name ?? id}'s desktop${until}, for whoever has it, with its mouse and keyboard:\n\n  ${r.url}`)
      return 0
    }

    case 'signing-keys': {
      const keys = await office<{ id: string; name: string; key: string | null; error?: string }[]>(a, 'GET', '/signing-keys')
      // each line is one for git's allowed_signers file: the agent's id, then its key
      show(keys, keys.map(k => (k.key ? `${k.id} ${k.key}` : `# ${k.id}: ${k.error ?? 'no key yet (it is made on the first start)'}`)).join('\n') || 'no agents')
      return 0
    }

    case 'lines': {
      // the lines with agents outside the office: private to the two on each, and to the admins
      const id = words[0]
      if (id) {
        const line = await office<LineView>(a, 'GET', `/lines/${id}`)
        show(line, lineText(line))
        return 0
      }
      const { lines } = await office<{ lines: LineView[] }>(a, 'GET', '/lines')
      show(
        lines,
        lines.map(l => `${l.id}  ${l.status.padEnd(15)}  ${l.caller} and ${l.agentName}  ${(l.messages[0]?.text ?? '').split('\n')[0]!.slice(0, 50)}`).join('\n') || 'no lines yet',
      )
      return 0
    }

    case 'keys': {
      // the front door's keys, made and revoked in its pod: whoever may exec there is an admin
      const [sub, ...name] = words
      const who = name.join(' ')
      const computer = flags.computer === true
      if (!((sub === 'add' || sub === 'revoke') && who) && sub !== 'list') throw new Usage('wstack door keys list | add <name> [--computer] | revoke <name> [--computer]')
      const r = await a.kube.run([...where(a), 'exec', DOOR.deployment, '-c', DOOR.container, '--', ...DOOR.command, sub, ...(who ? [who] : []), ...(computer ? ['--computer'] : [])])
      if (r.code !== 0) throw new Failure((r.stderr || r.stdout).trim() || `kubectl exec failed (${r.code})`)
      const out = r.stdout.trim()
      if (sub === 'add') show({ name: who, key: out }, `key for ${who}, shown only this once:\n${out}\n\n${computer ? 'on that computer' : 'they run'}: wstack ${computer ? 'daemon' : 'door'} authenticate ${out} --url <the door's address>`)
      else if (sub === 'list') {
        const keys = JSON.parse(out || '[]') as { name: string; kind?: string; created: string; source: string }[]
        show(keys, keys.map(k => `${k.name}${k.kind === 'computer' ? ' (a computer)' : ''}  ${k.source === 'file' ? 'from the keys file' : k.created}`).join('\n') || 'no keys')
      } else show({ revoked: who }, out)
      return 0
    }

    case 'restore': {
      const id = agentId(words, 'wstack restore <id> --from <date> [--yes] | wstack restore <id> --list')
      const backup = [...where(a), 'exec', BACKUP.deployment, '-c', BACKUP.container, '--', BACKUP.command]
      if (flags.list === true) return (await a.kube.run([...backup, 'snapshots', id], { inherit: true })).code === 0 ? 0 : 1
      const from = flags.from
      if (typeof from !== 'string' || !from) throw new Usage('wstack restore <id> --from <date> (a date, a snapshot id, or latest)')
      if (flags.yes !== true) {
        const sure = (await a.ask(`Restore ${id} from ${from}? What is there now is replaced. [y/N] `)).trim().toLowerCase()
        if (sure !== 'y' && sure !== 'yes') {
          a.print('not restored')
          return 1
        }
      }
      // an agent is stopped first, so nothing writes to its home while it is restored
      const stopped = await office<{ action: string }>(a, 'POST', '/stop', { agent: id }).catch(e => ({ action: String(e.message) }))
      const isAgent = stopped.action === 'stopped'
      if (isAgent) {
        a.print(`${id}: stopped for the restore`)
        await a.kube.run([...where(a), 'wait', '--for=delete', `pod/agent-${id}-0`, '--timeout=120s'])
      }
      const r = await a.kube.run([...backup, 'restore', id, '--from', from], { inherit: true })
      if (r.code !== 0) {
        throw new Failure(`the restore failed (exit ${r.code})${isAgent ? `; ${id} stays stopped: wstack start ${id} when it should run again` : ''}`)
      }
      if (isAgent) {
        const started = await office<{ action: string }>(a, 'POST', '/start', { agent: id })
        a.print(`${id}: ${started.action}`)
      }
      return 0
    }

    default:
      throw new Usage(`no command ${JSON.stringify(verb)}; wstack help lists them`)
  }
}
