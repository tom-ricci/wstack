/**
 * The live suite's cases: what people write to a room of three agents, and who should answer.
 * They are made from a seed, so two runs with the same seed ask the same things. Scoring needs no
 * model either, so both are tested in `bun test` (live.test.ts).
 */

export type LiveAgent = { id: string; name: string; does: string }

export const AGENTS: LiveAgent[] = [
  { id: '900000000000000001', name: 'Ada', does: 'Backend work: databases, queries, APIs' },
  { id: '900000000000000002', name: 'Ben', does: 'Design: colours, wording, web pages' },
  { id: '900000000000000003', name: 'Cleo', does: 'Operations: servers, deploys, backups' },
]

/** One message of a person's, `at` seconds after the case begins. */
export type LiveStep = { at: number; text: string }

export type LiveCase = {
  id: string
  family: Family
  steps: LiveStep[]
  /** Who should reply: exactly one agent, every agent, none, or the ones with these names. */
  expect: 'one' | 'all' | 'none' | { agent: string | string[] }
  /** What a reply has to say. */
  must?: string
  /** For a message sent in pieces: nobody can answer before the piece sent at this second. */
  waitFor?: number
  /** Nobody replies to the piece sent at this second. */
  quietAfter?: number
  /** From the piece sent at this second on, only this agent replies. */
  onlyAfter?: { at: number; agent: string }
  /** Said first, in a thread of its own: something one agent is told. */
  setup?: LiveStep[]
}

const CAPITALS = [
  ['France', 'Paris'], ['Japan', 'Tokyo'], ['Kenya', 'Nairobi'], ['Peru', 'Lima'], ['Norway', 'Oslo'], ['Egypt', 'Cairo'],
  ['Canada', 'Ottawa'], ['Chile', 'Santiago'], ['Poland', 'Warsaw'], ['Vietnam', 'Hanoi'], ['Ghana', 'Accra'], ['Cuba', 'Havana'],
] as const

/** A small seeded generator (mulberry32). */
function seeded(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1))
  return { int, pick: <T>(list: readonly T[]): T => list[int(0, list.length - 1)]! }
}

type Random = ReturnType<typeof seeded>
type Made = Omit<LiveCase, 'id' | 'family'>

const mention = (a: LiveAgent) => `<@${a.id}>`

function sum(r: Random) {
  const [a, b] = [r.int(3, 19), r.int(3, 19)]
  return { ask: `what is ${a} times ${b}`, short: `${a} times ${b}`, answer: String(a * b) }
}

function fact(r: Random) {
  if (r.int(0, 1) === 0) return sum(r)
  const [country, answer] = r.pick(CAPITALS)
  return { ask: `what is the capital of ${country}`, answer }
}

/** Each family is one habit of people in a chat that the office has to get right. */
export const FAMILIES = {
  /** A question for nobody in particular: one agent answers. */
  'ask-one': r => {
    const q = fact(r)
    return { steps: [{ at: 0, text: r.pick(['Which of you can tell me {}?', 'Can someone tell me {}?', 'Quick one: {}?']).replace('{}', q.ask) }], expect: 'one', must: q.answer }
  },
  /** A greeting and nothing more: one agent greets back, not the whole room. */
  greeting: r => ({ steps: [{ at: 0, text: r.pick(['good morning', 'hello there', 'evening!']) }], expect: 'one' }),
  /** A question for everyone. */
  'roll-call': r => ({
    steps: [{ at: 0, text: `${r.pick(['Everyone: reply with your name and', 'Roll call, all of you please: your name and'])} ${r.pick(['a fruit you like', 'an animal you like', 'a number between 1 and 10'])}.` }],
    expect: 'all',
  }),
  /** The same, with the "everyone" as a second message. */
  'late-everyone': r => ({
    steps: [
      { at: 0, text: r.pick(['What is a fruit you like?', 'Name an animal you like.', 'Pick a number between 1 and 10.']) },
      { at: r.pick([3, 6, 12]), text: r.pick(['Everyone', 'all of you', 'Everyone please']) },
    ],
    expect: 'all',
  }),
  /** One agent is asked, and then everyone is told to do the same: the others have to find out what. */
  'same-for-all': r => ({
    steps: [
      { at: 0, text: `${mention(r.pick(AGENTS))} ${r.pick(['tea or coffee?', 'which season suits you best?', 'name a city worth a visit.'])}` },
      { at: 30, text: r.pick(['Same for the rest of you', 'Now all of you, same thing', 'and everybody else too please']) },
    ],
    expect: 'all',
  }),
  /** A greeting first and the question after it. */
  'split-question': r => {
    const [q, at] = [fact(r), r.pick([2, 4, 8])]
    return { steps: [{ at: 0, text: r.pick(['Quick question', 'hey, got a sec?', 'one thing']) }, { at, text: `${q.ask}?` }], expect: 'one', must: q.answer, waitFor: at }
  },
  /** One question over three messages. */
  burst: r => {
    const q = fact(r)
    return { steps: [{ at: 0, text: 'So' }, { at: 2, text: 'I was wondering' }, { at: 4, text: `${q.ask}?` }], expect: 'one', must: q.answer, waitFor: 4 }
  },
  /** A question, then what was meant instead. */
  correction: r => {
    const [a, b, at] = [r.int(3, 12), r.int(3, 12), r.pick([2, 4, 8])]
    const [first, then, must] = r.pick([
      ['What is the capital of Australia?', 'sorry, I meant Austria', 'Vienna'],
      ['What is the capital of Slovakia?', 'oops, Slovenia I mean', 'Ljubljana'],
      [`What is ${a} times ${b}?`, `sorry, I meant ${a} times ${b + 1}`, String(a * (b + 1))],
    ] as const)
    return { steps: [{ at: 0, text: first }, { at, text: then }], expect: 'one', must }
  },
  /** A follow-up that names nobody belongs to the agent that was named before it. */
  'follow-up': r => {
    const [agent, first, then] = [r.pick(AGENTS), sum(r), sum(r)]
    return { steps: [{ at: 0, text: `${mention(agent)} ${first.ask}?` }, { at: 20, text: `and ${then.short}?` }], expect: { agent: agent.name }, must: then.answer }
  },
  /** A question in one agent's line of work goes to that agent. */
  specialty: r => {
    const [agent, text] = r.pick([
      ['Ada', 'The users table query got slow overnight. Which index would you look at first?'],
      ['Ada', 'Should the orders API return 404 or 410 for a deleted order?'],
      ['Ben', 'What colour should the error banner be?'],
      ['Ben', 'Can someone suggest better wording for the "Submit" button on the signup form?'],
      ['Cleo', 'How often should a small server be backed up?'],
      ['Cleo', 'Is it a bad idea to deploy on a Friday afternoon?'],
    ] as const)
    return { steps: [{ at: 0, text }], expect: { agent } }
  },
  /** A question, then why it was asked: the reason asks for nothing, so it is no second agent's work. */
  reason: r => {
    const [agent, text, why] = r.pick([
      ['Ada', 'Does a foreign key come with an index of its own?', 'I have a migration to write after lunch'],
      ['Ada', 'Is it fine to store prices as floats?', 'because the import gives me decimals'],
      ['Ben', 'Should a link look different from a button?', 'then I know what to draw for the help page'],
      ['Ben', 'Is light grey text on white readable enough?', "it's for the small print under the form"],
      ['Cleo', 'Do I need to restart nginx after a new certificate?', "tonight's checklist has a gap there"],
      ['Cleo', 'Can I test a backup without touching the live server?', "I'd like to try one this week"],
    ] as const)
    return { steps: [{ at: 0, text }, { at: r.pick([3, 6, 10]), text: why }], expect: { agent } }
  },
  /** Only the agent that was told something can answer it. */
  knowledge: r => {
    const [agent, number] = [r.pick(AGENTS), String(r.int(100, 999))]
    const [thing, told] = r.pick([['meeting room', 'the meeting is in room'], ['order number', 'my order number is'], ['table', 'we are at table']] as const)
    return {
      setup: [{ at: 0, text: `${mention(agent)} remember this for later: ${told} ${number}. Just reply ok.` }],
      steps: [{ at: 0, text: `Which ${thing} did I tell one of you earlier?` }],
      expect: { agent: agent.name },
      must: number,
    }
  },
  /** Two agents asked by name: both answer, and the third stays out of it. */
  'two-named': r => {
    const out = r.pick(AGENTS)
    const [a, b] = AGENTS.filter(x => x !== out) as [LiveAgent, LiveAgent]
    const text = r.pick(['how is your morning going?', 'is either of you waiting for something from me?', 'tell me a season you like, one each.'])
    return { steps: [{ at: 0, text: `${mention(a)} ${mention(b)} ${text}` }], expect: { agent: [a.name, b.name] } }
  },
  /** Two agents asked a thing each, then more of one of them, naming nobody: that agent's alone. */
  'own-part': r => {
    const out = r.pick(AGENTS)
    const [a, b] = AGENTS.filter(x => x !== out) as [LiveAgent, LiveAgent]
    const [first, more] = [sum(r), sum(r)]
    const from = r.int(0, CAPITALS.length - 1)
    const [country] = CAPITALS[from]!
    const [other, city] = CAPITALS[(from + r.int(1, CAPITALS.length - 1)) % CAPITALS.length]!
    const at = 40
    const [agent, then, must] = r.pick([[a, `and ${more.short}?`, more.answer], [b, `and of ${other}?`, city]] as const)
    return {
      steps: [{ at: 0, text: `${mention(a)} ${first.ask}? ${mention(b)} what is the capital of ${country}?` }, { at, text: then }],
      expect: { agent: [a.name, b.name] },
      must,
      onlyAfter: { at, agent: agent.name },
    }
  },
  /** An answer, then a word of thanks that asks for nothing. */
  thanks: r => {
    const [agent, q] = [r.pick(AGENTS), sum(r)]
    const at = 30
    return { steps: [{ at: 0, text: `${mention(agent)} ${q.ask}?` }, { at, text: r.pick(['perfect, thanks', 'ok good', 'sounds right to me']) }], expect: { agent: agent.name }, must: q.answer, quietAfter: at }
  },
  /** Something nobody has to answer. */
  fyi: r => ({
    steps: [{ at: 0, text: r.pick(['FYI the build is green now, nothing needed from anyone.', 'Just letting you know I am heading out for lunch. No reply needed.']) }],
    expect: 'none',
  }),
} satisfies Record<string, (r: Random) => Made>

export type Family = keyof typeof FAMILIES

/** `each` cases of every family (or of those named), in turns, so a run cut short has some of each. */
export function makeCases(seed: number, each: number, only: string[] = []): LiveCase[] {
  const unknown = only.filter(f => !(f in FAMILIES))
  if (unknown.length > 0) throw new Error(`no family ${unknown.join(', ')}: there is ${Object.keys(FAMILIES).join(', ')}`)
  const families = (Object.keys(FAMILIES) as Family[]).filter(f => only.length === 0 || only.includes(f))
  const cases: LiveCase[] = []
  for (let n = 1; n <= each; n++)
    // each case has a seed of its own, so leaving a family out doesn't change the others
    for (const family of families) cases.push({ id: `${family}-${n}`, family, ...(FAMILIES[family](seeded(hash(`${seed} ${family} ${n}`))) as Made) })
  return cases
}

function hash(text: string): number {
  let h = 2166136261
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  return h >>> 0
}

/** A message an agent sent during a case, `at` seconds after the case began. */
export type LiveReply = { by: string; at: number; text: string }

export type Score = {
  ok: boolean
  /** What went wrong, in words; empty when nothing did. */
  why: string[]
  /** Seconds from the person's last message to the first reply after it. */
  latency: number | null
}

export function score(c: LiveCase, replies: LiveReply[]): Score {
  const why: string[] = []
  const said = [...new Set(replies.map(r => r.by))].sort()
  const who = said.join(' and ') || 'nobody'
  if (c.expect === 'one' && said.length !== 1) why.push(`one agent should reply, and ${who} did`)
  if (c.expect === 'all' && said.length !== AGENTS.length) why.push(`every agent should reply, and ${who} did`)
  if (c.expect === 'none' && said.length > 0) why.push(`nobody should reply, and ${who} did`)
  if (typeof c.expect === 'object') {
    const wanted = [c.expect.agent].flat().sort().join(' and ')
    if (who !== wanted) why.push(`${wanted} should reply, and ${who} did`)
  }
  if (c.must && replies.length > 0 && !replies.some(r => says(r.text, c.must!))) why.push(`no reply says ${c.must}`)
  if (c.waitFor !== undefined) {
    const early = [...new Set(replies.filter(r => r.at < c.waitFor!).map(r => r.by))]
    if (early.length > 0) why.push(`${early.join(' and ')} replied before the question was there`)
  }
  if (c.quietAfter !== undefined) {
    const late = [...new Set(replies.filter(r => r.at > c.quietAfter!).map(r => r.by))]
    if (late.length > 0) why.push(`${late.join(' and ')} replied when there was nothing left to say`)
  }
  if (c.onlyAfter) {
    const { at, agent } = c.onlyAfter
    const after = [...new Set(replies.filter(r => r.at >= at).map(r => r.by))].sort().join(' and ') || 'nobody'
    if (after !== agent) why.push(`${agent} alone should reply to the last part, and ${after} did`)
  }
  const last = Math.max(...c.steps.map(s => s.at))
  const after = replies.filter(r => r.at >= last).map(r => r.at - last)
  return { ok: why.length === 0, why, latency: after.length > 0 ? Math.round(Math.min(...after) * 10) / 10 : null }
}

/** Whether a text has this word or number, standing on its own. */
function says(text: string, word: string): boolean {
  return new RegExp(`(?<![\\w.])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`, 'i').test(text)
}
