/**
 * The daemon's verbs of the wstack CLI, for the owner of a computer (parts/daemon). Node 18+, as the
 * rest of the CLI.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { COMPUTER_KEY } from '@wstack/front-door/protocol.ts'
import { Daemon, whoAmI } from '@wstack/daemon/daemon.ts'
import { home, isPaused, keyPath, readKey, readLog, readSettings, record, saveKey, setPaused, settingsPath, stateDir, type Entry } from '@wstack/daemon/settings.ts'

export const HELP = `let the office's agents run commands on this computer, in the projects you name

  wstack daemon authenticate <key> --url <door>
                                 save this computer's key (an admin makes it: wstack door keys add
                                 <computer> --computer)
  wstack daemon                  run it, in the foreground (a systemd user service, say)
  wstack daemon status           the settings it goes by, and whether the office knows the key
  wstack daemon pause            nothing new runs, and what runs is ended, until:
  wstack daemon resume
  wstack daemon log [--lines <n>]
                                 what agents asked for, what was decided and why, and how it ended

  Settings: ${settingsPath()}, read when the daemon starts:

    {
      "projects": { "site": "~/code/site" },
      "agents": ["ada"],
      "check": {
        "allow": ["git status", "git log *"],
        "deny": ["git push *"],
        "rules": "Never touch the staging server."
      },
      "chats": "own"
    }

  Only the agents named here get anything ("*": all of them). A command you deny never runs, one you
  allow runs, and any other is put to a model through your own Claude Code (check.model, else
  sonnet). When it doesn't answer, the command doesn't run. When it isn't sure, the agent has to say
  it more simply, and after five tries the office's admins get a card with the command; what you deny
  stays denied whatever they say. "unsure": "refuse" under check turns those cards off.

  "chats": "own" also lets them start Claude Code conversations in those projects, in auto mode, and
  go on with the ones they started. "all" opens your own conversations there to them too.
`

function line(e: Entry): string {
  const what = e.event === 'ended' ? `ended${e.exit === undefined ? '' : ` with ${e.exit}`}` : e.event
  return `${e.at.slice(0, 19).replace('T', ' ')}  ${e.agent}  ${e.project}  ${e.kind && e.kind !== 'run' ? `${e.kind}${e.chat ? ` ${e.chat.slice(0, 8)}` : ''}  ` : ''}${what}${e.by ? ` (${e.by})` : ''}: ${e.event === 'asked' ? e.command : (e.why ?? e.command)}`
}

export async function main(argv: string[], print: (s: string) => void = s => console.log(s)): Promise<number> {
  const flag = (name: string): string | undefined => {
    const i = argv.findIndex(a => a === `--${name}` || a.startsWith(`--${name}=`))
    if (i < 0) return undefined
    const [arg] = argv.splice(i, 1)
    return arg!.includes('=') ? arg!.slice(arg!.indexOf('=') + 1) : argv.splice(i, 1)[0]
  }
  const url = flag('url')
  const lines = flag('lines')
  const [verb = 'run', word] = argv
  const usage = (text: string) => (console.error(`usage: ${text}`), 2)
  try {
    switch (verb) {
      case 'help':
        print(HELP)
        return 0
      case 'authenticate': {
        if (!word) return usage('wstack daemon authenticate <key> --url <door>')
        if (!COMPUTER_KEY.test(word)) throw new Error("that isn't a computer's key (wck_ and 40 letters or digits). An admin makes one with: wstack door keys add <computer> --computer")
        const door = (url ?? process.env.WSTACK_DOOR_URL ?? readKey({})?.url ?? '').replace(/\/+$/, '')
        if (!door) return usage('wstack daemon authenticate <key> --url <door>')
        const me = await whoAmI({ url: door, key: word })
        saveKey({ url: door, key: word })
        print(`saved in ${keyPath()}: this computer is ${me.name} at ${door}`)
        return 0
      }
      case 'pause':
      case 'resume':
        setPaused(verb === 'pause')
        print(verb === 'pause' ? 'paused: nothing new runs here, and what runs is ended. wstack daemon resume brings it back' : 'resumed')
        return 0
      case 'log': {
        const entries = readLog(Number(lines) || 50)
        print(entries.map(line).join('\n') || `nothing yet (${stateDir()})`)
        return 0
      }
      case 'status': {
        const s = readSettings()
        const key = readKey(s)
        const who = key ? await whoAmI(key).then(me => `${me.name} at ${key.url}`, e => `the key was not taken by ${key.url}: ${(e as Error).message}`) : 'no key yet: wstack daemon authenticate <key> --url <door>'
        const projects = Object.entries(s.projects ?? {}).map(([name, path]) => `  ${name}: ${path}${existsSync(home(path)) ? '' : " (isn't there)"}`)
        print(
          [
            `computer: ${who}`,
            `settings: ${settingsPath()}${existsSync(settingsPath()) ? '' : " (isn't there)"}`,
            `projects:${projects.length ? `\n${projects.join('\n')}` : ' none'}`,
            `chats:    ${s.chats ?? 'off'}`,
            `agents:   ${(s.agents ?? []).join(', ') || 'none, so nobody gets anything'}`,
            `paused:   ${isPaused() ? 'yes' : 'no'}`,
          ].join('\n'),
        )
        return 0
      }
      case 'run': {
        const settings = readSettings()
        const key = readKey(settings)
        if (!key) throw new Error('no key yet: wstack daemon authenticate <key> --url <door>')
        const log = (l: string) => console.error(`wstack daemon: ${l}`)
        if (!settings.agents?.length) log('no agents are named in the settings, so every request is refused')
        const daemon = new Daemon({ key, settings, paused: isPaused, record, startedFile: join(stateDir(), 'chats.json'), log })
        const stop = () => void daemon.stop().then(() => process.exit(0))
        process.on('SIGTERM', stop)
        process.on('SIGINT', stop)
        await daemon.work()
        // stopped: stop() exits once what ran has ended
        return await new Promise<number>(() => {})
      }
      default:
        return usage(`no command ${JSON.stringify(`daemon ${verb}`)}; wstack daemon help lists them`)
    }
  } catch (e) {
    console.error(`wstack: ${e instanceof Error ? e.message : e}`)
    return 1
  }
}
