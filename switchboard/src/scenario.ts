/**
 * A scripted server for trying the harness with a real Claude Code session and no Discord: the
 * people and fellow agents are lines in a JSON file, posted on a timeline, and everything the
 * agent does is written to a log. See scenarios/ for examples.
 *
 *   SWITCHBOARD_SCENARIO=scenarios/broadcast.json bun src/server.ts
 */

import { appendFileSync, readFileSync, writeFileSync } from 'fs'
import { DEFAULT_FEATURES, DEFAULT_REACTIONS, DEFAULT_TIMING, type Config, type Features, type Timing } from './config.ts'
import { FakeServer, FakeTransport } from './fake.ts'
import type { ChannelInfo } from './types.ts'

type ScenarioFile = {
  /** The agent under test. */
  self: string
  users: { id: string; name: string; role: 'admin' | 'member' | 'agent' | 'stranger' }[]
  channels: ChannelInfo[]
  /** Posted before the agent connects: history it was not there for. */
  before?: { by: string; in: string; text: string }[]
  /** Posted after it connects, `at` seconds from the start. */
  events: { at: number; by: string; in: string; text: string; replyToLast?: boolean; react?: string }[]
  timing?: Partial<Timing>
  features?: Partial<Features>
  /** Where the transcript of the room is written. */
  log: string
}

export function loadScenario(path: string, stateDir: string) {
  const file = JSON.parse(readFileSync(path, 'utf8')) as ScenarioFile
  const server = new FakeServer()
  for (const user of file.users) server.addUser(user.id, user.name, user.role === 'agent')
  for (const channel of file.channels) server.addChannel(channel)
  for (const line of file.before ?? []) server.post(line.by, line.in, line.text)

  const ids = (role: string) => file.users.filter(u => u.role === role).map(u => u.id)
  const config: Config = {
    token: 'scenario',
    stateDir,
    admins: ids('admin'),
    members: ids('member'),
    memberRoles: [],
    agents: ids('agent').filter(id => id !== file.self),
    servers: [],
    channels: file.channels.filter(c => c.kind !== 'dm').map(c => c.id),
    timing: { ...DEFAULT_TIMING, ...(file.timing ?? {}) },
    features: { ...DEFAULT_FEATURES, ...(file.features ?? {}) },
    reactions: DEFAULT_REACTIONS,
    intents: { members: false, presence: false },
    protectedPaths: [],
  }
  const transport = new FakeTransport(server, server.users.get(file.self)!)

  writeFileSync(file.log, '')
  const note = (line: string) => appendFileSync(file.log, `${new Date().toISOString().slice(11, 19)} ${line}\n`)
  let logged = 0
  /** Writes every new message in the room to the transcript, with the reactions on the ones before. */
  const flush = () => {
    for (; logged < server.messages.length; logged++) {
      const m = server.messages[logged]!
      note(`${m.authorName} in ${server.channels.get(m.channelId)?.name ?? m.channelId}${m.replyToId ? ' (reply)' : ''}: ${m.content}`)
    }
  }
  const reactions = () => {
    for (const [messageId, byEmoji] of server.reactions) {
      const text = server.messages.find(m => m.id === messageId)?.content ?? messageId
      const marks = [...byEmoji].filter(([, who]) => who.size > 0).map(([emoji, who]) => `${emoji}×${who.size}`)
      if (marks.length > 0) note(`  reactions on "${text.slice(0, 50)}": ${marks.join(' ')}`)
    }
    const presence = server.presences.get(file.self)
    if (presence) note(`  presence: ${presence.status} "${presence.text}"`)
  }

  /** Starts the timeline. Call once the agent is connected. */
  const begin = () => {
    flush()
    for (const event of file.events) {
      setTimeout(() => {
        const mine = server.messages.filter(m => m.authorId === file.self && m.channelId === event.in)
        const last = mine[mine.length - 1]
        if (event.react && last) server.addReaction(event.by, last.id, event.react)
        else server.post(event.by, event.in, event.text, { replyTo: event.replyToLast ? last?.id : undefined })
        flush()
      }, event.at * 1000)
    }
    setInterval(flush, 500)
    setInterval(reactions, 15_000)
  }
  return { config, transport, begin }
}
