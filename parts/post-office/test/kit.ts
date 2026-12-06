/**
 * Scenario tests: a room on a fake Discord, agents with the real harness, and a script of what
 * people and agents do. What comes out is a transcript of only what someone could see: the
 * messages and reactions in the room, what each session was handed, and what each tool answered.
 * That transcript is checked against a golden file, so the tests hold through any refactor that
 * does not change what people or agents see.
 *
 * A scenario is YAML (see test/scenarios/README.md). Of the harness, the kit uses only what
 * host.ts uses: the Switchboard constructor, the tools (callTool) and the router.
 */

import { callTool } from '../tools.ts'
import type { Features, Timing } from '@wstack/common/config.ts'
import { Switchboard, type Passer, type Selector } from '../core.ts'
import { FakeServer, FakeTransport, testConfig } from '@wstack/common/fake.ts'
import { createRouter, type RouterConfig } from '@wstack/router/router.ts'
import { channelTag } from '@wstack/desk/session-host.ts'
import { Store } from '@wstack/common/store.ts'

type Role = 'admin' | 'member' | 'stranger'

/** A scenario file, as written. */
export type Scenario = {
  /** What the scenario shows, in a sentence. */
  about: string
  /** The agents, by name. Each runs the harness. A name can carry what it does, for the router. */
  agents: (string | Record<string, string>)[]
  /** The people, by name, with their role. */
  people: Record<string, Role>
  /** Server channels by name (each is a text channel). Defaults to [general]. */
  channels?: string[]
  /** People who have a DM with each agent. */
  dms?: string[]
  /** With a router: its answers, in order, as agent names to wake. Without, agents take turns. */
  router?: boolean
  features?: Partial<Features>
  timing?: Partial<Timing>
  steps: Step[]
}

/**
 * One thing that happens. Each step is a map with one key:
 *   post:   { by, in, text, reply_to?, files? }   a person or agent posts; "@Name" mentions
 *   wait:   seconds                              time passes; every harness gets its tick
 *   call:   { agent, tool, args }                an agent calls a tool; "m3" and channel names resolve
 *   react:  { by, on, emoji }
 *   edit:   { on, text }
 *   delete: { on }
 *   wake:   [names] or { agents, loop }          the router's next answer: whom it wakes, and what it says of a loop
 *   state:  { Agent: busy | idle | waiting }     what Claude Code says the session is doing
 *   restart: Agent                               the harness stops and starts again, keeping its store
 *   stop: Agent / start: Agent                   the harness is down for a while (to miss messages)
 *   ask:    { agent, id, tool, description, input? }  Claude Code asks the admins for a permission
 *   note:   text                                 a line in the transcript, for the reader
 */
export type Step = Record<string, unknown>

type Agent = { id: string; name: string; core: Switchboard; store: Store; transport: FakeTransport; up: boolean }

const START = Date.UTC(2026, 0, 5, 9, 0, 0)

const idOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '')

export async function run(scenario: Scenario): Promise<string> {
  let time = START
  const clock = { now: () => time }
  const server = new FakeServer(clock.now)
  const out: string[] = []
  const stamp = () => {
    const s = Math.round((time - START) / 1000)
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }

  // people and agents
  const names = new Map<string, string>() // id → name
  const people = Object.entries(scenario.people)
  for (const [name] of people) {
    server.addUser(idOf(name), name)
    names.set(idOf(name), name)
  }
  const agentDefs = scenario.agents.map(a => (typeof a === 'string' ? { name: a, does: undefined } : { name: Object.keys(a)[0]!, does: Object.values(a)[0] }))
  for (const a of agentDefs) {
    server.addUser(idOf(a.name), a.name, true)
    names.set(idOf(a.name), a.name)
  }
  const userId = (name: string) => {
    const id = idOf(name)
    if (!names.has(id)) throw new Error(`no one is called ${name}`)
    return id
  }

  // channels
  const channelNames = scenario.channels ?? ['general']
  for (const name of channelNames) server.addChannel({ id: name, kind: 'text', name, serverId: 's1', serverName: 'Workshop' })
  const dmId = (person: string, agent: string) => `dm-${idOf(person)}-${idOf(agent)}`
  for (const person of scenario.dms ?? [])
    for (const a of agentDefs) server.addChannel({ id: dmId(person, a.name), kind: 'dm', name: `dm with ${person}`, dmUserId: userId(person) })
  /** "general", "#general", or "dm Sam" (in an agent's own view, or the person's DM with `agent`). */
  const channelId = (where: string, agent?: string): string => {
    const dm = where.match(/^dm (?:with )?(\S+)(?: and (\S+))?$/i)
    if (dm) {
      const person = dm[1]!
      const other = dm[2] ?? agent
      if (!other) throw new Error(`"${where}": say whose DM, as "dm ${person} and Ada"`)
      return dmId(person, other)
    }
    const name = where.replace(/^#/, '')
    if (!server.channels.has(name)) throw new Error(`no channel ${where}`)
    return name
  }
  const channelLabel = (id: string): string => {
    const c = server.channels.get(id)
    if (!c) return id
    if (c.kind === 'dm') {
      const [, person, agent] = id.split('-')
      return `dm ${names.get(person!)}↔${names.get(agent!)}`
    }
    return c.parentName ? `#${c.parentName} › ${c.name}` : `#${c.name}`
  }

  // messages get short labels in order: m1, m2, ...
  const labels = new Map<string, string>()
  const label = (id: string) => {
    if (!labels.has(id)) labels.set(id, `m${labels.size + 1}`)
    return labels.get(id)!
  }
  const messageId = (ref: unknown): string => {
    const r = String(ref)
    for (const [id, l] of labels) if (l === r) return id
    throw new Error(`no message ${r}`)
  }
  /** Ids in what the harness says, as the labels a reader can follow; times relative to the start. */
  const readable = (text: string): string =>
    text
      .replace(/(?<![\d-])\d{4,}(?![\d-])/g, id => (server.messages.some(m => m.id === id) ? label(id) : id))
      .replace(/\b(dm-[a-z0-9]+-[a-z0-9]+)\b/g, id => channelLabel(id).replace(/^dm /, 'dm:'))
      .replace(/<@(\w+)>/g, (all, id) => (names.has(id) ? `@${names.get(id)}` : all))

  // the router, with scripted answers
  const answers: { wake: string[]; loop?: string }[] = []
  /** What went wrong in the scenario itself, reported when it ends. */
  const problems: string[] = []
  const routerConfig: RouterConfig = {
    port: 0,
    model: 'scenario',
    agents: agentDefs.map(a => ({ id: idOf(a.name), name: a.name, description: a.does })),
  }
  const router = scenario.router
    ? createRouter(
        routerConfig,
        async () => {
          const next = answers.shift()
          if (!next) {
            problems.push(`at ${stamp()} the router was asked, and the scenario had no answer left (add a \`wake:\` step)`)
            throw new Error('no scripted answer')
          }
          return JSON.stringify({ wake: next.wake.map(idOf), reason: 'scripted', ...(next.loop ? { loop: next.loop } : {}) })
        },
        0,
      )
    : null
  /** Calls out of the harness that wait on real timers (the router's gathering, an interrupt's wait): settling waits for them. */
  let inFlight = 0
  const tracked = async <T>(work: () => Promise<T>): Promise<T> => {
    inFlight++
    try {
      return await work()
    } finally {
      inFlight--
    }
  }
  // what the harness gets back, as makeSelector (agent.ts) hands it over
  const selector: Selector | undefined = router
    ? request =>
        tracked(async () => {
          const d = await router.select(request)
          return { wake: d.wake, reading: d.reading, ...(d.loop ? { loop: d.loop } : {}), ...(d.attachments ? { attachments: d.attachments } : {}) }
        })
    : undefined

  const agents: Agent[] = []
  const byName = (name: string): Agent => {
    const a = agents.find(x => x.name.toLowerCase() === String(name).toLowerCase())
    if (!a) throw new Error(`no agent ${name}`)
    return a
  }

  const passer: Passer | undefined = router
    ? request =>
        tracked(async () => {
          const result = await router.pass(request)
          for (const a of agents) for (const h of router.handovers(a.id)) await a.core.onHandover(h.message, h.from, h.reason)
          return result
        })
    : undefined

  const make = (def: { name: string }, store = new Store(':memory:')): Agent => {
    const id = idOf(def.name)
    const config = testConfig({
      token: 'scenario',
      stateDir: '/tmp/switchboard-scenario',
      admins: people.filter(([, r]) => r === 'admin').map(([n]) => idOf(n)),
      members: people.filter(([, r]) => r === 'member').map(([n]) => idOf(n)),
      agents: agentDefs.map(a => idOf(a.name)).filter(x => x !== id),
      channels: channelNames,
      timing: scenario.timing,
      features: scenario.features,
      router: router ? 'scenario' : undefined,
    })
    const transport = new FakeTransport(server, server.users.get(id)!)
    // the session host reports the session: idle until a scenario says otherwise. Its word stands
    // over the harness's own guess that a delivery or a tool call means work (hook: false)
    if (!guarded.has(store)) {
      guarded.add(store)
      const setFact = store.setFact.bind(store)
      store.setFact = (key, value) => (key === 'session' && value.includes('"hook":false') ? undefined : setFact(key, value))
    }
    if (store.getFact('session') === null) setSession(store, 'idle', clock.now())
    const agent: Agent = { id, name: def.name, core: null as unknown as Switchboard, store, transport, up: false }
    agent.core = new Switchboard({
      config,
      store,
      transport,
      now: clock.now,
      selector,
      passer,
      interrupter: async () => {
        handed.push(`${stamp()} ${def.name}'s turn is interrupted (Escape) to make room for a follow-up`)
        // the interrupt ends the turn: the host records the session idle from then on
        setSession(store, 'idle', clock.now())
        inFlight++
        setTimeout(() => inFlight--, 1500)
      },
      emit: n => {
        handed.push(`${stamp()} → ${def.name} is handed:\n${indent(readable(channelTag('discord', n.meta, n.content)))}`)
      },
      permissionAnswer: (requestId, allow) => handed.push(`${stamp()} → ${def.name}'s permission ${requestId}: ${allow ? 'allowed' : 'denied'}`),
    })
    return agent
  }
  const handed: string[] = []

  // what someone could see change since the last step
  let shownMessages = 0
  let shownPrompts = 0
  let shownReactions = new Map<string, string>()
  const presences = new Map<string, string>()
  const flush = () => {
    for (; shownMessages < server.messages.length; shownMessages++) {
      const m = server.messages[shownMessages]!
      const reply = m.replyToId ? ` (reply to ${label(m.replyToId)})` : ''
      const files = m.attachments.length ? ` [files: ${m.attachments.map(f => f.name).join(', ')}]` : ''
      out.push(`${stamp()} ${label(m.id)} ${m.authorName} in ${channelLabel(m.channelId)}${reply}: ${readable(m.content)}${files}`)
    }
    for (; shownPrompts < server.permissionPrompts.length; shownPrompts++) {
      const { userIds, request } = server.permissionPrompts[shownPrompts]!
      out.push(`${stamp()} permission prompt (${request.requestId}) to ${userIds.map(id => names.get(id) ?? id).join(', ')}: ${request.toolName}: ${request.description} [${request.inputPreview}]`)
    }
    out.push(...handed.splice(0))
    const now = new Map<string, string>()
    for (const [messageId, byEmoji] of server.reactions) {
      for (const [emoji, who] of byEmoji)
        for (const user of who) now.set(`${label(messageId)} ${emoji} ${names.get(user) ?? user}`, '')
    }
    for (const key of now.keys()) if (!shownReactions.has(key)) out.push(`${stamp()} ${key.replace(/^(\S+) (\S+) (.+)$/, '$3 reacts $2 on $1')}`)
    for (const key of shownReactions.keys()) if (!now.has(key)) out.push(`${stamp()} ${key.replace(/^(\S+) (\S+) (.+)$/, '$3 takes back $2 on $1')}`)
    shownReactions = now
    for (const [id, p] of server.presences) {
      const line = `${p.status}${p.text ? ` "${readable(p.text)}"` : ''}`
      if (presences.get(id) !== line) {
        presences.set(id, line)
        out.push(`${stamp()} ${names.get(id) ?? id} shows as ${line}`)
      }
    }
  }
  const settle = async () => {
    const turns = async () => {
      for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r))
    }
    await turns()
    for (let waited = 0; inFlight > 0; waited += 2) {
      if (waited >= 10_000) throw new Error(`a call out of the harness (the router, or an interrupt) still has not finished after 10 s, at ${stamp()}`)
      await new Promise(r => setTimeout(r, 2))
      await turns()
    }
    await turns()
  }

  for (const def of agentDefs) agents.push(make(def))
  out.push(`# ${scenario.about}`)
  for (const a of agents) {
    await a.core.start()
    a.up = true
  }
  await settle()
  flush()

  const resolveArgs = (agent: Agent, args: Record<string, unknown>): Record<string, unknown> => {
    const resolved: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(args)) {
      if (key === 'chat_id') resolved[key] = channelId(String(value), agent.name)
      else if (key === 'message_id' || key === 'reply_to') resolved[key] = messageId(value)
      else if (key === 'user_id') resolved[key] = userId(String(value))
      else resolved[key] = value
    }
    return resolved
  }
  const mentions = (text: string) => text.replace(/@(\w+)/g, (all, name) => (names.has(idOf(name)) ? `<@${idOf(name)}>` : all))

  for (const step of scenario.steps) {
    const [kind, value] = Object.entries(step)[0] as [string, any]
    switch (kind) {
      case 'post': {
        const author = userId(value.by)
        const where = channelId(value.in, names.get(author))
        const files = (value.files as string[] | undefined)?.map((name, i) => ({ id: `f${i}`, name, size: 1000, type: 'text/plain', url: `https://files.invalid/${name}` }))
        server.post(author, where, mentions(String(value.text)), { replyTo: value.reply_to ? messageId(value.reply_to) : undefined, attachments: files })
        break
      }
      case 'wait': {
        const seconds = Number(value)
        // one tick a second, as the harness's own timer would
        for (let s = 0; s < seconds; s++) {
          time += 1000
          for (const a of agents) if (a.up) await a.core.tick()
          await settle()
          flush()
        }
        break
      }
      case 'call': {
        const agent = byName(value.agent)
        const args = resolveArgs(agent, value.args ?? {})
        const result = await callTool(agent.core, value.tool, args)
        await settle()
        flush()
        const shown = Object.entries(value.args ?? {}).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')
        out.push(`${stamp()} ${agent.name} calls ${value.tool}(${shown})${result.isError ? ' → error' : ''}:\n${indent(readable(result.content.map(c => c.text).join('\n')))}`)
        break
      }
      case 'react':
        server.addReaction(userId(value.by), messageId(value.on), value.emoji)
        break
      case 'edit':
        server.editMessage(messageId(value.on), mentions(String(value.text)))
        out.push(`${stamp()} ${label(messageId(value.on))} is edited: ${value.text}`)
        break
      case 'delete':
        server.deleteMessage(messageId(value.on))
        out.push(`${stamp()} ${label(messageId(value.on))} is deleted`)
        break
      case 'wake':
        // [names], or { agents: [names], loop: "what the router tells them" }
        if (Array.isArray(value)) answers.push({ wake: value.map(String) })
        else answers.push({ wake: (value.agents as string[]).map(String), loop: value.loop })
        break
      case 'state':
        // what the session host records as the CLI reports it: working or idle
        for (const [name, state] of Object.entries(value as Record<string, 'working' | 'idle'>)) {
          setSession(byName(name).store, state, clock.now())
        }
        break
      case 'stop': {
        const a = byName(value)
        await a.core.stop()
        a.up = false
        out.push(`${stamp()} ${a.name}'s harness stops`)
        break
      }
      case 'start':
      case 'restart': {
        const a = byName(value)
        if (a.up) await a.core.stop()
        const fresh = make({ name: a.name }, a.store)
        agents[agents.indexOf(a)] = fresh
        out.push(`${stamp()} ${a.name}'s harness starts again`)
        await fresh.core.start()
        fresh.up = true
        break
      }
      case 'ask': {
        const agent = byName(value.agent)
        await agent.core.askPermission({ requestId: value.id, toolName: value.tool, description: value.description, inputPreview: value.input ?? '' })
        break
      }
      case 'note':
        out.push(`-- ${value}`)
        break
      default:
        throw new Error(`unknown step "${kind}"`)
    }
    await settle()
    flush()
  }
  for (const a of agents) if (a.up) await a.core.stop()
  if (answers.length > 0) problems.push(`${answers.length} scripted router answer(s) were never asked for`)
  if (problems.length > 0) throw new Error(problems.join('\n'))
  return out.join('\n') + '\n'
}

function indent(text: string): string {
  return text
    .split('\n')
    .map(line => `    ${line}`)
    .join('\n')
}

/** The session's state in the record, as the session host writes it (session-host.ts). */
const guarded = new WeakSet<Store>()

function setSession(store: Store, state: 'working' | 'idle', at: number): void {
  store.setFact('hook_seen', String(at))
  store.setFact('session', JSON.stringify({ state, at, hook: true }))
}
