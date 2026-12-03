#!/usr/bin/env bun
/**
 * Shadow mode: run the harness against real Discord traffic without it doing anything there and
 * without a Claude Code session. It listens with the bot's token, keeps its own record, and
 * writes what it would have handed to the session, and what it would have done on Discord, to a
 * log. For checking the harness next to whatever the agent is really using.
 *
 *   SWITCHBOARD_STATE_DIR=/path/to/dir bun src/shadow.ts
 */

import { appendFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { configProblems, loadConfig } from './config.ts'
import { Switchboard } from './core.ts'
import { DiscordTransport } from './discord.ts'
import { Store } from './store.ts'
import type { Transport } from './types.ts'

const config = loadConfig()
if (!process.env.SWITCHBOARD_STATE_DIR) config.stateDir = join(config.stateDir, 'shadow')
mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })
const logFile = join(config.stateDir, 'shadow.jsonl')
const write = (entry: Record<string, unknown>) => appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
const log = (line: string) => {
  process.stderr.write(`switchboard shadow: ${line}\n`)
  write({ log: line })
}

for (const problem of configProblems(config)) log(problem)
if (!config.token) process.exit(1)

const real = new DiscordTransport({ token: config.token, servers: config.servers, channels: config.channels, intents: config.intents, log })
let fakeId = 0
const would = (action: string, detail: Record<string, unknown>) => write({ would: action, ...detail })

/** The real transport for everything that reads; a log line for everything that would write. */
const readOnly: Transport = {
  me: () => real.me(),
  start: handlers => real.start(handlers),
  stop: () => real.stop(),
  listChannels: () => real.listChannels(),
  members: () => real.members(),
  names: ids => real.names(ids),
  rolesOf: (serverId, userId) => real.rolesOf(serverId, userId),
  channel: id => real.channel(id),
  history: (id, query) => real.history(id, query),
  send: async (channelId, options) => (would('send', { channelId, ...options }), `shadow-${++fakeId}`),
  edit: async (channelId, messageId, text) => would('edit', { channelId, messageId, text }),
  react: async (channelId, messageId, emoji) => would('react', { channelId, messageId, emoji }),
  unreact: async (channelId, messageId, emoji) => would('unreact', { channelId, messageId, emoji }),
  typing: async () => {},
  createThread: async (channelId, name) => (would('create_thread', { channelId, name }), `shadow-${++fakeId}`),
  createForumPost: async (channelId, title) => (would('create_forum_post', { channelId, title }), `shadow-${++fakeId}`),
  openDm: async userId => (would('open_dm', { userId }), `shadow-${++fakeId}`),
  setPresence: async presence => would('presence', presence),
  download: async () => [],
  askPermission: async () => {},
}

const store = new Store(join(config.stateDir, 'record.sqlite'))
const core = new Switchboard({
  config,
  store,
  transport: readOnly,
  log,
  emit: notification => write({ deliver: notification }),
})

process.on('SIGTERM', () => void core.stop().finally(() => process.exit(0)))
process.on('SIGINT', () => void core.stop().finally(() => process.exit(0)))
process.on('unhandledRejection', e => log(`unhandled rejection: ${e}`))

await core.start()
log(`listening; log at ${logFile}`)
setInterval(() => void core.tick().catch(e => log(`tick failed: ${e}`)), 1000)
