#!/usr/bin/env bun
/**
 * Gets agents ready for a deploy, through the manager's admin socket, and waits until they are:
 * each one writes a handoff and parks, so a restart loses nothing.
 *
 *   bun src/prepare.ts --socket /run/switchboard-admin/admin.sock prepare (--all | AGENT...)
 *       [--reason TEXT] [--notes-file FILE] [--timeout SECONDS]
 *   bun src/prepare.ts --socket ... release
 *   bun src/prepare.ts announce --notes-file FILE [--reason TEXT] [--webhook-file FILE]
 *
 * AGENT is an agent's bot id or name. prepare exits 0 once every agent is ready, and 3 when the
 * timeout (1260 s: an agent gets ten minutes, then its turn is stopped and it gets ten more)
 * passed first, or when the manager no longer knows the prepare (it restarted meanwhile): the
 * deploy decides what to do then. release lets parked agents go
 * on (each starts again from its handoff); run it after the deploy, whatever happened.
 * announce posts a deploy's patch notes for people, to the Discord webhook whose URL is in the
 * webhook file (announce.ts). Without one it does nothing; it never fails a deploy.
 */

import { existsSync, readFileSync } from 'fs'
import { announce } from './announce.ts'

type Status = { id: string; ready: string[]; waiting: string[]; unwritten: string[]; unknown?: string[]; agents?: string[] }

const args = process.argv.slice(2)
function take(flag: string): string | undefined {
  const i = args.indexOf(flag)
  if (i < 0) return undefined
  const [, value] = args.splice(i, 2)
  return value
}
const socket = take('--socket') ?? '/run/switchboard-admin/admin.sock'
const reason = take('--reason')
const notesFile = take('--notes-file')
const webhookFile = take('--webhook-file')
const timeout = Number(take('--timeout') ?? 1260)
const all = args.includes('--all')
const [command, ...agents] = args.filter(a => a !== '--all')

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const response = await fetch(`http://manager${path}`, {
    unix: socket,
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  } as RequestInit)
  return { status: response.status, data: (await response.json().catch(() => ({}))) as T }
}

const say = (line: string) => console.log(`switchboard-prepare: ${line}`)

if (command === 'release') {
  const { data } = await call<{ released: string[] }>('POST', '/release')
  say(data.released?.length ? `released ${data.released.join(', ')}` : 'released (nobody was parked)')
  process.exit(0)
}

if (command === 'announce') {
  const notes = notesFile ? readFileSync(notesFile, 'utf8') : ''
  const webhook = webhookFile && existsSync(webhookFile) ? readFileSync(webhookFile, 'utf8').trim() : ''
  if (!notes.trim()) say('no patch notes to post')
  else if (!webhook) say('no webhook for patch notes is set up; not posted')
  else {
    const result = await announce(notes, { webhook, reason })
    const messages = (n: number) => `${n} message${n === 1 ? '' : 's'}`
    if (!result.error) say(`patch notes posted (${messages(result.posted)})`)
    else say(`${result.posted ? `patch notes cut short after ${messages(result.posted)}` : 'patch notes not posted'}: ${result.error}`)
  }
  process.exit(0)
}

if (command !== 'prepare' || (!all && agents.length === 0)) {
  console.error('usage: prepare.ts [--socket PATH] prepare (--all | AGENT...) [--reason TEXT] [--notes-file FILE] [--timeout SECONDS] | release | announce --notes-file FILE [--reason TEXT] [--webhook-file FILE]')
  process.exit(2)
}

const notes = notesFile ? readFileSync(notesFile, 'utf8') : undefined
const { status, data: made } = await call<Status>('POST', '/prepare', { agents: all ? 'all' : agents, reason, notes })
if (status === 404) {
  // a manager from before deploys waited: nothing to wait for
  say('the manager does not know prepare yet; going on without waiting')
  process.exit(0)
}
if (made.unknown?.length) say(`unknown agents, left out: ${made.unknown.join(', ')}`)
if (!made.agents?.length) {
  say('no agents to wait for')
  process.exit(0)
}
say(`${made.id}: waiting for ${made.agents.join(', ')} to hand off (up to ${timeout} s)`)

const until = Date.now() + timeout * 1000
let last = ''
while (true) {
  const { status: found, data } = await call<Status>('GET', `/prepare/${made.id}`)
  if (found === 404) {
    // the manager restarted (it keeps prepares in memory), or someone released it: nothing left to wait for
    say(`the manager no longer knows ${made.id} (it restarted, or the prepare was released); not waiting any longer`)
    process.exit(3)
  }
  const line = `ready: ${data.ready?.join(', ') || 'none'}; waiting: ${data.waiting?.join(', ') || 'none'}`
  if (line !== last) say(line)
  last = line
  if (data.waiting && data.waiting.length === 0) {
    if (data.unwritten?.length) say(`parked without a handoff (out of time): ${data.unwritten.join(', ')}`)
    say('every agent is ready')
    process.exit(0)
  }
  if (Date.now() > until) {
    say(`timed out after ${timeout} s; still waiting for ${data.waiting?.join(', ')}`)
    process.exit(3)
  }
  await Bun.sleep(3000)
}
