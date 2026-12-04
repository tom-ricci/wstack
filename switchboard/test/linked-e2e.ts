#!/usr/bin/env bun
/**
 * End to end through the post office, with a real Claude Code session (it costs a few cents of
 * model calls, so it is not part of `bun test`):
 *
 *   bun test/linked-e2e.ts            (ANTHROPIC_MODEL picks the model; haiku by default)
 *
 * A post office runs here over a fake Discord, and host.ts runs as the agent would, with
 * config.postOffice set and no bot token. A person asks the agent something; the answer has to come
 * back through the link and out as the agent's bot. Then the agent is asked to send a file, which
 * has to cross the link as bytes.
 */

import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DEFAULT_REACTIONS, DEFAULT_TIMING, type Config } from '../src/config.ts'
import { FakeServer, FakeTransport } from '../src/fake.ts'
import { PostOffice } from '../src/postoffice.ts'
import type { SendOptions } from '../src/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'linked-e2e-'))
const server = new FakeServer()
server.addUser('admin1', 'Sam')
server.addUser('botA', 'Ada', true)
server.addChannel({ id: 'general1', kind: 'text', name: 'general', serverId: 's1', serverName: 'Workshop' })

const sentFiles: string[] = []
class Recording extends FakeTransport {
  override async send(channelId: string, options: SendOptions): Promise<string> {
    for (const f of options.files ?? []) sentFiles.push(await Bun.file(f).text())
    return super.send(channelId, options)
  }
}

const harness: Omit<Config, 'stateDir' | 'token'> = {
  admins: ['admin1'], members: [], memberRoles: [], agents: [], servers: [], channels: ['general1'],
  timing: { ...DEFAULT_TIMING }, features: { plainHistory: true, pass: false, interrupt: true, addressedOnly: false, handoff: false },
  reactions: { ...DEFAULT_REACTIONS }, intents: { members: false, presence: false }, protectedPaths: [],
}
const office = new PostOffice({
  dir: join(dir, 'office'),
  desks: [{ id: 'ada', config: { ...harness, token: 'x', stateDir: '' }, linkToken: 'ada-link' }],
  transportFor: () => new Recording(server, server.users.get('botA')!),
  log: line => console.log(`[post office] ${line}`),
})
const http = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r, s) => office.server.upgrade(r, s), websocket: { ...office.server.websocket, maxPayloadLength: 128 * 1024 * 1024 } })
await office.start()

const work = join(dir, 'work')
const state = join(dir, 'agent-state')
const configFile = join(dir, 'agent.json')
writeFileSync(configFile, JSON.stringify({ ...harness, stateDir: state, postOffice: `ws://127.0.0.1:${http.port}/link` }))
await Bun.$`mkdir -p ${work}`
writeFileSync(join(work, 'CLAUDE.md'), 'You are Ada, a test agent. Keep answers to one short line.')
writeFileSync(join(work, 'fruit.txt'), 'a fruit file')

const agent = Bun.spawn(['bun', join(import.meta.dir, '../src/host.ts')], {
  cwd: work,
  // none of this machine's own agent settings: no Remote Control under its name, no state dir of its own
  env: { ...process.env, SWITCHBOARD_REMOTE_CONTROL: '', SWITCHBOARD_STATE_DIR: state, SWITCHBOARD_CONFIG: configFile, SWITCHBOARD_LINK_TOKEN: 'ada-link', DISCORD_BOT_TOKEN: '', ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL ?? 'haiku', IS_SANDBOX: '1' },
  stdout: 'inherit',
  stderr: 'inherit',
})

const desk = office.desks.get('ada')!
const until = async (what: string, check: () => boolean, ms: number) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await Bun.sleep(250)
  }
  console.log(`ok: ${what}`)
}

let failed = false
try {
  await until('the agent signed in', () => desk.link.connected, 60_000)
  server.post('admin1', 'general1', '<@botA> What is 6 times 7? Answer with just the number, using the reply tool.')
  await until('the answer came back out as the bot', () => server.messages.some(m => m.authorId === 'botA' && m.content.includes('42')), 180_000)
  server.post('admin1', 'general1', `<@botA> Please send me the file ${join(work, 'fruit.txt')} as an attachment with the reply tool (files parameter).`)
  await until('the file crossed the link as bytes', () => sentFiles.includes('a fruit file'), 180_000)
} catch (e) {
  failed = true
  console.error(String(e))
}
console.log('--- what the bot said:')
for (const m of server.messages.filter(m => m.authorId === 'botA')) console.log(`  ${m.content}`)
agent.kill()
await office.stop()
http.stop(true)
process.exit(failed ? 1 : 0)
