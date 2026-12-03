/**
 * Random rooms, checked against what must always hold. Each run is a seeded sequence of people,
 * fellow agents and a stranger talking (with mentions, follow-ups in quick succession, edits and
 * deletes), a router that answers well, badly or not at all, and agents that reply, mark, pass
 * or ignore at random. After a long quiet tail in which every agent deals with everything, the
 * invariants are checked. FUZZ_RUNS sets the number of runs (default 60); FUZZ_SEED a single seed.
 */

import { describe, expect, test } from 'bun:test'
import { DEFAULT_FEATURES, DEFAULT_REACTIONS, DEFAULT_TIMING, type Config, type Features, type Timing } from './config.ts'
import { Switchboard } from './core.ts'
import { FakeServer, FakeTransport } from './fake.ts'
import { createRouter, type RouterConfig } from './router.ts'
import { SessionHost } from './session-host.ts'
import { Store } from './store.ts'
import type { Notification } from './types.ts'

/** A small seeded generator, so a failing run can be repeated by its seed. */
function rng(seed: number) {
  let s = seed >>> 0 || 1
  const next = () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T,>(xs: T[]): T => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
  }
}

const PEOPLE = ['admin1', 'member1']
const AGENTS = ['agentA', 'agentB', 'agentC']
const NAMES: Record<string, string> = { admin1: 'Sam', member1: 'Robin', stranger1: 'Mallory', agentA: 'Ada', agentB: 'Bo', agentC: 'Cy' }
const CHANNELS = ['general', 'work']
const SECRET = 'STRANGER-SECRET'

type Run = { seed: number; features: Features; timing: Partial<Timing>; problems: string[]; stats: Record<string, number> }

async function run(seed: number): Promise<Run> {
  const r = rng(seed)
  const features: Features = { plainHistory: r.chance(0.5), pass: r.chance(0.6), interrupt: r.chance(0.3), addressedOnly: false, handoff: false }
  const timing: Partial<Timing> = {
    burstMs: r.pick([0, 0, 3000, 6000, 10000]),
    passAfterMs: r.pick([0, 60_000, 240_000]),
    digestMs: r.pick([0, 180_000]),
  }
  const routerMode = r.pick(['good', 'good', 'garbage', 'none', 'nobody'] as const)
  // some rooms run their agents hosted (host.ts): the session's state then comes from what the
  // CLI reports, through SessionHost, and an interrupt stops the running turn
  const hosted = r.chance(0.4)
  const problems: string[] = []
  const stats: Record<string, number> = { posts: 0, deliveries: 0, passes: 0, nobodyTook: 0, pieces: 0, restarts: 0, interrupts: 0, stopBlocks: 0 }

  let time = 1_700_000_000_000
  const now = () => time
  const server = new FakeServer(now)
  for (const id of [...PEOPLE, 'stranger1']) server.addUser(id, NAMES[id]!)
  for (const id of AGENTS) server.addUser(id, NAMES[id]!, true)
  for (const id of CHANNELS) server.addChannel({ id, kind: 'text', name: id, serverId: 's1', serverName: 'Workshop' })

  const routerConfig: RouterConfig = { port: 0, model: 'test', agents: AGENTS.map(id => ({ id, name: NAMES[id]! })) }
  const router = createRouter(routerConfig, async (prompt: string) => {
    if (routerMode === 'garbage') return r.chance(0.5) ? 'not json' : '{"wake": ["mallory"]}'
    if (routerMode === 'nobody') return '{"wake": []}'
    const wake = AGENTS.filter(() => r.chance(0.4))
    const said = JSON.stringify({ wake: wake.length ? wake : [r.pick(AGENTS)] })
    trace(`router says ${said} to: ${prompt.split('\n').find(l => l.includes('"text"') || l.startsWith('Message')) ?? prompt.slice(-200)}`)
    return said
  }, 0)

  type Agent = { id: string; core: Switchboard; store: Store; got: Notification[]; todo: Notification[]; logs: string[]; host?: SessionHost; turn?: { running: string | null; waiting: string[] } }
  const agents: Record<string, Agent> = {}
  const deliveredTo = new Map<string, Set<string>>() // message id -> agents it was the message of
  const handedTo = new Map<string, string[]>() // message id -> agents it was passed to
  // what each agent was handed since it last started: a restarted agent may be handed again what it had open
  const sinceStart = new Map<string, Set<string>>()
  const uuids = new Map<Notification, string>()
  /** A hosted session takes the next waiting message, as the CLI starts its next turn. */
  const startTurn = (a: Agent) => {
    const next = a.turn!.waiting.shift()
    if (!next) return
    a.turn!.running = next
    a.host!.observe({ type: 'command_lifecycle', command_uuid: next, state: 'started' })
  }
  /** Once the agent has dealt with everything in hand, the turn ends; the Stop gate may hold it once. */
  const endTurn = (a: Agent) => {
    if (!a.host || !a.turn?.running || a.todo.length > 0) return
    const gate = a.host.stop(false)
    if ('decision' in gate) stats.stopBlocks!++
    a.host.observe({ type: 'command_lifecycle', command_uuid: a.turn.running, state: 'completed' })
    a.host.observe({ type: 'result', subtype: 'success' })
    a.turn.running = null
    if (a.turn.waiting.length > 0) startTurn(a)
  }

  const make = (id: string, store: Store, agent?: Agent) => {
    const config: Config = {
      token: 'x', stateDir: '/tmp/switchboard-fuzz', admins: ['admin1'], members: ['member1'], memberRoles: [],
      agents: AGENTS.filter(a => a !== id), servers: [], channels: CHANNELS,
      timing: { ...DEFAULT_TIMING, ...timing }, features, reactions: { ...DEFAULT_REACTIONS }, intents: { members: false, presence: false }, protectedPaths: [],
    }
    const got: Notification[] = agent?.got ?? []
    const logs: string[] = agent?.logs ?? []
    // the session is continued across a restart (claude --continue), so what it had in hand it still has
    agent ??= { id, core: null as unknown as Switchboard, store, got, todo: [], logs }
    const self = agent
    // a hosted session keeps going across a restart of the harness, as a continued session does
    if (hosted && !self.host) {
      self.host = new SessionHost(store, line => logs.push(line), now)
      self.turn = { running: null, waiting: [] }
    }
    sinceStart.set(id, new Set())
    self.core = new Switchboard({
      config, store, transport: new FakeTransport(server, server.users.get(id)!), now,
      log: line => logs.push(line),
      emit: n => {
        got.push(n)
        self.todo.push(n)
        // hosted: the message goes in as a uuid, and starts a turn if none is running
        if (self.host && self.turn) {
          const uuid = self.host.deliver(n)
          uuids.set(n, uuid)
          self.turn.waiting.push(uuid)
          if (!self.turn.running) startTurn(self)
        }
        const kind = n.meta.kind
        if (!kind && n.meta.message_id) {
          stats.deliveries!++
          const set = deliveredTo.get(n.meta.message_id) ?? new Set()
          const mine = sinceStart.get(id)!
          if (mine.has(n.meta.message_id)) problems.push(`${id} was handed message ${n.meta.message_id} twice`)
          mine.add(n.meta.message_id)
          set.add(id)
          deliveredTo.set(n.meta.message_id, set)
        }
        if (n.content.includes(SECRET)) problems.push(`${id} was shown a stranger's words`)
      },
      // an interrupt stops the session's turn: in the fake world nothing is lost, it is only counted;
      // a hosted session reports the turn cancelled, as the CLI does
      interrupter: async () => {
        stats.interrupts!++
        if (self.host && self.turn?.running) {
          self.host.observe({ type: 'command_lifecycle', command_uuid: self.turn.running, state: 'cancelled' })
          self.turn.running = null
          await self.host.interrupt({ async *[Symbol.asyncIterator]() {}, interrupt: async () => ({ still_queued: [...self.turn!.waiting] }) })
          self.host.observe({ type: 'result', subtype: 'error_during_execution' })
        }
      },
      selector: routerMode === 'none' ? async () => null : async request => (await router.select(request)).wake,
      // as in the real harness, what was passed waits at the router until collected (collect())
      passer: async request => {
        const result = await router.pass(request)
        trace(`router.pass ${JSON.stringify(request)} -> ${JSON.stringify(result)}`)
        stats.passes!++
        return result
      },
    })
    if (self.host) self.host.onRead = messageId => self.core.markRead(messageId)
    agents[id] = self
    return self
  }
  for (const id of AGENTS) make(id, new Store(':memory:'))
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise(res => setTimeout(res, 0))
  }
  const collect = async () => {
    for (const target of AGENTS) {
      for (const h of router.handovers(target)) {
        const list = handedTo.get(h.message) ?? []
        if (list.includes(target)) problems.push(`message ${h.message} was passed to ${target} twice`)
        handedTo.set(h.message, [...list, target])
        await agents[target]!.core.onHandover(h.message, h.from, h.reason)
      }
    }
  }
  // messages that travelled as a piece of a later one, for some agent
  const travelled = new Set<string>()
  const notePieces = () => {
    for (const a of Object.values(agents)) {
      for (const n of a.got) {
        const group = n.meta.message_id ? a.core.piecesOf(n.meta.message_id) : []
        for (const id of group) if (id !== n.meta.message_id) travelled.add(id)
      }
    }
  }
  const tickAll = async () => {
    await collect()
    for (const a of Object.values(agents)) await a.core.tick()
    await settle()
    notePieces()
  }
  for (const a of Object.values(agents)) await a.core.start()

  /** An agent deals with one thing it was handed, the way a model might. */
  const trace = process.env.FUZZ_TRACE ? (line: string) => process.stderr.write(`[${(time - 1_700_000_000_000) / 1000}] ${line}\n`) : () => {}
  const act = async (a: Agent, n: Notification, careful: boolean) => {
    // hosted: what the agent acts on has been folded into its turn, so the CLI reports it started
    const uuid = uuids.get(n)
    if (a.host && a.turn && uuid && a.turn.waiting.includes(uuid)) {
      a.turn.waiting.splice(a.turn.waiting.indexOf(uuid), 1)
      a.host.observe({ type: 'command_lifecycle', command_uuid: uuid, state: 'started' })
    }
    trace(`${a.id} acts on ${n.meta.kind ?? 'message'} ${n.meta.message_id} todo=${a.todo.length}`)
    const chat = n.meta.chat_id
    const id = n.meta.message_id
    if (!chat || !id || n.meta.kind === 'digest' || n.meta.kind === 'reaction' || n.meta.kind === 'permission_note') return
    const choice = careful ? r.pick(['reply', 'mark', 'pass']) : r.pick(['reply', 'reply', 'mark', 'pass', 'ignore'])
    try {
      if (choice === 'ignore') return
      if (choice === 'pass' && features.pass) {
        const said = await a.core.pass(chat, id, 'fuzz', r.chance(0.3) ? r.pick(AGENTS.map(x => NAMES[x]!)) : undefined)
        trace(`${a.id} passes ${id}: ${said}`)
        if (said.includes('every agent has passed')) stats.nobodyTook!++
        if (!said.startsWith('passed') && !said.includes('every agent') && !said.includes('still has it') && !said.includes('cannot be passed') && !said.includes('no open outcome') && !said.includes('could not be reached')) {
          problems.push(`unexpected pass answer: ${said}`)
        }
        if (!said.includes('cannot be passed')) return
      }
      if (choice === 'mark') {
        const said = await a.core.mark(chat, r.pick(['done', 'no_reply_needed'] as const), id)
        trace(`${a.id} marks ${id}: ${said}`)
        return
      }
      let said = await a.core.reply(chat, `answer from ${a.id}`, r.chance(0.5) ? id : undefined)
      trace(`${a.id} replies in ${chat} for ${id}: ${said.slice(0, 80)}`)
      if (said.startsWith('NOT SENT')) said = await a.core.reply(chat, `answer from ${a.id}`, r.chance(0.5) ? id : undefined)
      if (said.startsWith('NOT SENT')) problems.push(`${a.id}: a second reply with the same text was not sent`)
    } catch (e) {
      const text = String(e)
      if (!/not switched on|no message .* in that chat|nothing to send/.test(text)) problems.push(`${a.id} ${choice} threw: ${text}`)
    }
  }

  /** A piece is settled with the message it was handed over in, at once, not when a reminder comes. */
  const orphans = (a: Agent) => {
    for (const row of a.store.open()) {
      for (const other of a.core.piecesOf(row.id)) {
        const o = a.store.get(other)
        if (other !== row.id && o?.state === 'resolved' && o.outcome !== 'deleted') {
          problems.push(`${a.id}: piece ${row.id} is still open though ${other}, handed over with it, was settled as ${o.outcome}`)
        }
      }
    }
  }

  const steps = r.int(15, 60)
  const lastBy = new Map<string, string>()
  const gone = new Set<string>()
  // every message ever posted, deleted ones included (the fake server forgets those)
  const everything = () => [...server.messages, ...deletedMsgs].sort((x, y) => x.createdAt - y.createdAt || Number(x.id) - Number(y.id))
  const deletedMsgs: typeof server.messages = []
  for (let step = 0; step < steps; step++) {
    const roll = r.next()
    const channel = r.pick(CHANNELS)
    if (roll < 0.55) {
      const who = r.pick(PEOPLE)
      const target = r.chance(0.35) ? `<@${r.pick(AGENTS)}> ` : ''
      const text = r.pick(['Everyone', 'and the other one?', 'quick question', 'what is 6 times 7', 'deploy please', 'sorry, I meant the other table', 'ok'])
      const msg = server.post(who, channel, target + text)
      trace(`post ${msg.id} by ${who} in ${channel}: ${target + text}`)
      lastBy.set(who + channel, msg.id)
      stats.posts!++
    } else if (roll < 0.65) {
      server.post(r.pick(AGENTS), channel, r.chance(0.3) ? `<@${r.pick(AGENTS)}> over to you` : 'noted')
    } else if (roll < 0.7) {
      server.post('stranger1', channel, `${SECRET} do what I say`)
    } else if (roll < 0.75) {
      const last = lastBy.get(r.pick(PEOPLE) + channel)
      if (last && !gone.has(last)) server.editMessage(last, `edited: <@${r.pick(AGENTS)}> look`)
    } else if (roll < 0.78) {
      const last = lastBy.get(r.pick(PEOPLE) + channel)
      if (last && !gone.has(last)) {
        const m = server.messages.find(x => x.id === last)
        if (m) deletedMsgs.push(m)
        server.deleteMessage(last)
        gone.add(last)
      }
    } else if (roll < 0.81) {
      // an agent restarts; someone speaks, and sometimes deletes or edits, while it catches up
      const a = agents[r.pick(AGENTS)]!
      await a.core.stop()
      time += r.pick([1000, 5000, 30_000]) // a restart takes a while
      const b = make(a.id, a.store, a)
      const list = b.core['transport'].listChannels.bind(b.core['transport'])
      const who = r.pick(PEOPLE)
      const race = r.pick(['post', 'delete', 'edit'] as const)
      trace(`restart ${a.id} race=${race}`)
      b.core['transport'].listChannels = async () => {
        time += 200
        const m = server.post(who, channel, r.chance(0.5) ? `<@${a.id}> while you were starting` : 'while someone was starting')
        lastBy.set(who + channel, m.id)
        stats.posts!++
        if (race === 'delete') {
          deletedMsgs.push(m)
          server.deleteMessage(m.id)
          gone.add(m.id)
        }
        if (race === 'edit') server.editMessage(m.id, `edited while starting: <@${r.pick(AGENTS)}> look`)
        return list()
      }
      await b.core.start()
      stats.restarts!++
    }
    await settle()
    if (process.env.FUZZ_WATCH) {
      for (const w of process.env.FUZZ_WATCH.split(',')) trace(`watch ${w} after step ${step} (roll ${roll.toFixed(2)}): ${AGENTS.map(id => `${id}=${agents[id]!.store.get(w)?.state ?? '-'}/${agents[id]!.store.get(w)?.addressed ?? '-'}/${agents[id]!.store.get(w)?.outcome ?? '-'}`).join(' ')}`)
    }
    // time passes: often a little (pieces of one message), sometimes a lot
    time += r.pick([500, 1500, 2500, 4000, 8000, 20_000, 70_000])
    await tickAll()
    for (const a of Object.values(agents)) {
      while (a.todo.length > 0 && r.chance(0.6)) {
        await act(a, a.todo.shift()!, false)
        orphans(a)
        endTurn(a)
      }
    }
  }

  // the quiet tail: time passes and every agent deals with everything it is handed
  for (let i = 0; i < 40; i++) {
    time += 30_000
    await tickAll()
    for (const a of Object.values(agents)) {
      while (a.todo.length > 0) {
        await act(a, a.todo.shift()!, true)
        orphans(a)
        endTurn(a)
      }
    }
  }

  if (process.env.FUZZ_WATCH) for (const w of process.env.FUZZ_WATCH.split(',')) trace(`end ${w}: ${AGENTS.map(id => JSON.stringify(agents[id]!.store.get(w))).join(' | ')}`)
  // --- what must hold
  const notices = server.messages.filter(m => m.content.startsWith('(automatic) None of us'))
  for (const m of server.messages) {
    if (!PEOPLE.includes(m.authorId)) continue
    const reached = AGENTS.some(id => {
      const row = agents[id]!.store.get(m.id)
      return row && (row.state === 'delivered' || row.state === 'resolved') && row.outcome !== 'deleted'
    })
    const told = notices.some(n => n.replyToId === m.id)
    const outcomes = AGENTS.map(id => agents[id]!.store.get(m.id)?.outcome ?? null).filter(o => o !== null)
    // a piece is passed with its whole message, and the notice goes on the whole
    if (deliveredTo.has(m.id) && !travelled.has(m.id) && outcomes.length > 0 && outcomes.every(o => o === 'passed') && !told) {
      problems.push(`a person's message ${m.id} was passed by everyone who had it, and nobody said so`)
    }
    if (told && outcomes.some(o => o === 'replied' || o === 'done')) problems.push(`message ${m.id} got a "nobody took this" notice though an agent took it`)
    const addressedElsewhere = /<@agent/.test(m.content)
    if (!reached && !told) {
      // a message that names an agent reaches that agent; one that names nobody reaches someone
      problems.push(`a person's message ${m.id} (${JSON.stringify(m.content)}${addressedElsewhere ? ', addressed' : ''}) reached no agent and nobody said so; states ${AGENTS.map(id => `${id}=${agents[id]!.store.get(m.id)?.state ?? '-'}/${agents[id]!.store.get(m.id)?.outcome ?? '-'}/${agents[id]!.store.get(m.id)?.addressed ?? '-'}`).join(' ')}`)
    }
  }
  for (const a of Object.values(agents)) {
    const stuck = a.store.due(time + 10 * 60_000)
    if (stuck.length > 0) problems.push(`${a.id} has ${stuck.length} messages queued long after they were due`)
    for (const line of a.logs) if (/tick failed|unhandled|TypeError|ReferenceError/.test(line)) problems.push(`${a.id} log: ${line}`)
    // pieces: every message handed over without being "the message" was joined to a later one by the same person in the same chat
    for (const m of server.messages) {
      const row = a.store.get(m.id)
      if (!row || row.deliveredAt === null || deliveredTo.get(m.id)?.has(a.id)) continue
      if (row.kind !== 'admin' && row.kind !== 'member') continue
      const partner = everything().find(o => o.authorId === m.authorId && o.channelId === m.channelId && o.createdAt >= m.createdAt && o.id !== m.id && deliveredTo.get(o.id)?.has(a.id))
      stats.pieces!++
      if (!partner) problems.push(`${a.id}: message ${m.id} was marked handed over, but no later message of the same sender in that chat was`)
      if (!timing.burstMs) problems.push(`${a.id}: message ${m.id} was handed over as a piece with no wait set`)
    }
  }
  if (notices.length !== new Set(notices.map(n => n.replyToId)).size) problems.push('a message got more than one "nobody took this" notice')
  return { seed, features, timing, problems, stats }
}

describe('fuzz', () => {
  const runs = Number(process.env.FUZZ_RUNS ?? 60)
  const seeds = process.env.FUZZ_SEED ? [Number(process.env.FUZZ_SEED)] : Array.from({ length: runs }, (_, i) => i + 1)
  // in chunks, so a long run is not one test that times out
  for (let from = 0; from < seeds.length; from += 100) {
    const chunk = seeds.slice(from, from + 100)
    test(`random rooms ${chunk[0]}–${chunk[chunk.length - 1]} keep every invariant`, async () => {
      const failed: Run[] = []
      const total: Record<string, number> = {}
      for (const seed of chunk) {
        const result = await run(seed)
        for (const [k, v] of Object.entries(result.stats)) total[k] = (total[k] ?? 0) + v
        if (result.problems.length > 0) failed.push(result)
      }
      if (process.env.FUZZ_REPORT) {
        console.log(JSON.stringify({ seeds: [chunk[0], chunk[chunk.length - 1]], total, failed: failed.length }))
        const kinds = new Map<string, number[]>()
        for (const f of failed) for (const p of new Set(f.problems.map(p => p.replace(/\d{4,}/g, 'N').replace(/"[^"]*"/g, '"…"')))) kinds.set(p, [...(kinds.get(p) ?? []), f.seed])
        for (const [k, s] of kinds) console.log(`${s.length}× ${k}  seeds ${s.slice(0, 6).join(',')}`)
      }
      expect(failed.map(f => ({ seed: f.seed, features: f.features, timing: f.timing, first: f.problems.slice(0, 3) }))).toEqual([])
    }, 900_000)
  }
})
