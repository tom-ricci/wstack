/** Runs one command in a project's folder, in a process group of its own, so that all of it can be ended. */

import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { MAX_OUTPUT } from '@wstack/front-door/protocol.ts'

/**
 * The folder a job names (site, or site/docs), which has to be in the project once every link
 * is followed. It is where the command starts: it can go elsewhere, which is the check's to weigh.
 */
export function folderOf(project: string, projects: Record<string, string>): string {
  const [name, ...rest] = project.split('/')
  if (!name || !Object.hasOwn(projects, name)) throw new Error(`no project ${JSON.stringify(name)} here`)
  let root: string
  try {
    root = realpathSync(projects[name]!)
  } catch {
    throw new Error(`${name}'s folder isn't there`)
  }
  let folder: string
  try {
    folder = realpathSync([root, ...rest].join(sep))
  } catch {
    throw new Error(`no folder ${rest.join('/')} in ${name}`)
  }
  if (folder !== root && !folder.startsWith(root + sep)) throw new Error(`${rest.join('/')} is outside ${name}`)
  if (!statSync(folder).isDirectory()) throw new Error(`${project} is not a folder`)
  return folder
}

export type Ended = { exit?: number; why?: string; stopped?: boolean }
export type Running = { ended: Promise<Ended>; stop(why: string): void }

export function run(command: string, folder: string, seconds: number, say: (output: string) => void, killAfterMs = 5000): Running {
  // no input and no terminal: sudo and ssh can't ask for a password, and fail
  const child = spawn('bash', ['-lc', command], { cwd: folder, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let why: string | null = null
  let sent = 0
  const kill = (signal: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, signal)
    } catch {}
  }
  const stop = (reason: string) => {
    if (why !== null) return
    why = reason
    kill('SIGTERM')
    setTimeout(() => kill('SIGKILL'), killAfterMs).unref()
  }
  const more = (text: string) => {
    if (!text || sent >= MAX_OUTPUT) return
    const part = text.slice(0, MAX_OUTPUT - sent)
    sent += part.length
    say(sent < MAX_OUTPUT ? part : `${part}\n[over ${MAX_OUTPUT} characters: the rest is left out]\n`)
  }
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8')
    stream.on('data', (d: Buffer) => more(decoder.write(d)))
    stream.on('end', () => more(decoder.end()))
  }
  const timer = setTimeout(() => stop(`it took longer than ${seconds} s`), seconds * 1000)
  const ended = new Promise<Ended>(resolve => {
    const finish = (result: Ended) => {
      clearTimeout(timer)
      resolve(why !== null ? { stopped: true, why } : result)
    }
    child.on('error', e => finish({ why: `it could not be run: ${e.message}` }))
    child.on('exit', (code, signal) => {
      // what it left running in the background ends with it, and lets go of the output
      kill('SIGTERM')
      const last = setTimeout(() => {
        kill('SIGKILL')
        child.stdout.destroy()
        child.stderr.destroy()
      }, 1000)
      child.on('close', () => {
        clearTimeout(last)
        finish(code !== null ? { exit: code } : { why: `it was ended by ${signal}` })
      })
    })
  })
  return { ended, stop }
}
