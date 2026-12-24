/**
 * Turns what happened in the office into test cases, without what was said. `wstack-logs sweep`
 * finds the moments in shared chats where getting it right is hard (several agents answered one
 * question, nobody did, a message was passed on), for an agent to read and write anew with made-up
 * names and content. `wstack-logs leaks` then looks for anything of the office's in what it wrote.
 * Both read `messages`; neither writes anything.
 */

import type { Clickhouse } from './clickhouse.ts'

/** One mailbox's row of a message. */
export type MessageRow = {
  agent: string
  message_id: string
  at: number
  chat_id: string
  chat: string
  chat_kind: string
  sender_id: string
  sender: string
  sender_kind: string
  addressed: string
  text: string
  outcome: string
  reminders: number
}

/** A message as the room had it: one, however many mailboxes hold it. */
export type Message = {
  id: string
  at: number
  chatId: string
  chat: string
  /** An agent's id, or a person's name. */
  from: string
  who: 'person' | 'agent' | 'other'
  everyone: boolean
  text: string
  /** What became of it, by agent. */
  outcomes: Record<string, string>
  reminded: boolean
}

/** What the router said of a message, by the message's id. */
export type Decision = { message_id: string; woke: string[]; reason: string }

export type Moment = { chat: string; signals: string[]; messages: (Message & { signals: string[] })[] }

/** What makes a message worth a look, and what it may show. */
export const SIGNALS: Record<string, string> = {
  'several answered': 'more than one agent answered a message that was not for everyone',
  'nobody answered': "a person's message that no agent answered or marked: right for a thank-you, wrong for a question",
  everyone: 'a message for every agent, or for a role',
  'in pieces': 'a person went on within a minute, before or after an answer',
  passed: 'an agent gave the message on to another',
  reminded: 'an agent had to be reminded of it',
  failed: 'an agent could not answer it',
}

const SOON = 60_000
const ANSWER = 5 * 60_000
/** What was said longer before or after than this is another conversation. */
const NEAR = 30 * 60_000
const isPerson = (kind: string) => kind === 'admin' || kind === 'member'

/** The mailboxes' rows as the messages of each chat, oldest first. DMs and lines stay out: they are private. */
export function chatsOf(rows: MessageRow[]): Message[][] {
  const messages = new Map<string, Message>()
  // a mention holds an id; an agent's own rows say whose it is
  const agents = new Map(rows.filter(r => r.sender_kind === 'self').map(r => [r.sender_id, r.agent]))
  const named = (text: string) => text.replace(/<@!?(\d+)>/g, (whole, id: string) => (agents.has(id) ? `@${agents.get(id)}` : whole))
  for (const r of rows) {
    if (r.chat_kind === 'dm' || r.chat_kind === 'line') continue
    const m = messages.get(r.message_id) ?? { id: r.message_id, at: r.at, chatId: r.chat_id, chat: r.chat, from: r.sender, who: 'other', everyone: false, text: named(r.text), outcomes: {}, reminded: false }
    // the sender's own mailbox has it as "self", the others as an agent's
    if (r.sender_kind === 'self') [m.who, m.from] = ['agent', r.agent]
    else if (m.who === 'other') m.who = isPerson(r.sender_kind) ? 'person' : r.sender_kind === 'agent' ? 'agent' : 'other'
    if (r.addressed === 'everyone') m.everyone = true
    if (r.outcome) m.outcomes[r.agent] = r.outcome
    if (r.reminders > 0) m.reminded = true
    messages.set(r.message_id, m)
  }
  const chats = Map.groupBy([...messages.values()].sort((a, b) => a.at - b.at), m => m.chatId)
  return [...chats.values()]
}

/** The signals of the message at `i` in its chat. */
function signalsOf(chat: Message[], i: number): string[] {
  const m = chat[i]!
  const found: string[] = []
  const outcomes = Object.values(m.outcomes)
  if (outcomes.includes('passed')) found.push('passed')
  if (outcomes.includes('failed')) found.push('failed')
  if (m.who !== 'person' || !m.text.trim()) return found
  if (m.reminded) found.push('reminded')
  const rest = chat.slice(i + 1)
  const next = rest.findIndex(x => x.who === 'person')
  const answers = (next < 0 ? rest : rest.slice(0, next)).filter(x => x.who === 'agent' && x.at - m.at < ANSWER)
  if (m.everyone) found.push('everyone')
  else if (new Set(answers.map(x => x.from)).size > 1) found.push('several answered')
  const more = rest[next]
  const goesOn = more !== undefined && more.from === m.from && more.at - m.at < SOON
  if (goesOn) found.push('in pieces')
  else if (answers.length === 0 && outcomes.length === 0) found.push('nobody answered')
  return found
}

/** The moments worth a look, newest first, each with the messages around it. */
export function moments(rows: MessageRow[], { before = 2, after = 4 } = {}): Moment[] {
  const found: Moment[] = []
  for (const chat of chatsOf(rows)) {
    const signals = chat.map((_, i) => signalsOf(chat, i))
    let end = -1
    for (const [i, s] of signals.entries()) {
      if (s.length === 0) continue
      const near = (n: number) => chat[n] !== undefined && Math.abs(chat[n].at - chat[i]!.at) < NEAR
      let [from, to] = [i, i]
      while (i - from < before && near(from - 1)) from--
      while (to - i < after && near(to + 1)) to++
      // one that touches the last moment's messages belongs to it
      const last = end >= 0 && from <= end + 1 && near(end) ? found.at(-1) : undefined
      const moment = last ?? { chat: chat[0]!.chat, signals: [], messages: [] }
      if (!last) found.push(moment)
      for (let n = last ? end + 1 : from; n <= to; n++) moment.messages.push({ ...chat[n]!, signals: signals[n]! })
      moment.signals = [...new Set([...moment.signals, ...s])]
      end = Math.max(end, to)
    }
  }
  return found.sort((a, b) => b.messages.at(-1)!.at - a.messages.at(-1)!.at)
}

/** What to do with them, printed above them: the agent that runs this needs nothing else. */
export const HOW_TO = `These are real conversations from your office. Turn the ones that teach something into tests in the
wstack repository (work in a checkout of it), and let nothing of them get out.

1. For each moment, name the habit in a sentence that would fit any office ("a person asks who has a
   file, and only one agent does"). Skip it if you can't, or if a family in
   parts/post-office/test/live/cases.ts or a scenario in parts/post-office/test/scenarios/ has it.
2. Write it from that sentence alone, with this text out of sight: made-up names, another topic,
   other words. Who should answer goes in a live family; what people and agents see, step by step,
   goes in a scenario. What happened here is not always what should have.
3. Stage it and run: git diff --cached | wstack-logs leaks
   Change whatever it finds. It is a net and not a promise, so read the diff yourself as well.
4. Open one pull request with all of them, for a person to review. Say which habit each one tests, and
   nothing of where it came from. With nothing new, open none.`

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The moments as text, for the agent to read. */
export function sweepText(found: Moment[], days: number, most: number, decisions: Decision[] = []): string {
  const routed = new Map(decisions.map(d => [d.message_id, d]))
  const range = `the last ${days === 1 ? 'day' : `${days} days`}`
  if (found.length === 0) return `Nothing in ${range} stands out in the shared chats, so there is nothing to write.\n`
  const shown = found.slice(0, most)
  const out = [HOW_TO, '', `${shown.length === found.length ? found.length : `The newest ${shown.length} of ${found.length}`} from ${range}. The signals:`]
  for (const [name, what] of Object.entries(SIGNALS)) if (shown.some(m => m.signals.includes(name))) out.push(`  ${name}: ${what}`)
  for (const [n, moment] of shown.entries()) {
    out.push('', `── ${n + 1}. ${moment.chat} (${moment.signals.join(', ')})`)
    const start = moment.messages[0]!.at
    for (const m of moment.messages) {
      const text = oneLine(m.text)
      const became = Object.entries(m.outcomes).map(([agent, outcome]) => `${agent} ${outcome}`).join(', ')
      out.push(`+${Math.round((m.at - start) / 1000)}s ${m.who} ${m.from}: ${text.length > 300 ? `${text.slice(0, 300)}…` : text}${became ? `  [${became}]` : ''}${m.signals.length ? `  <- ${m.signals.join(', ')}` : ''}`)
      const decision = routed.get(m.id)
      if (decision && m.who === 'person') out.push(`      the router woke ${decision.woke.join(', ') || 'nobody'}: ${oneLine(decision.reason)}`)
    }
  }
  return `${out.join('\n')}\n`
}

export type Leak = { line: number; what: string; found: string }

/** How many words in a row make a copy. Fewer are how everyone talks. */
const RUN = 5
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? []

/** Addresses that are nobody's, and the ones a case may link to. */
const NOBODYS = /^(?:[\w-]+\.)*(?:example\.(?:com|org|net)|[\w-]+\.(?:example|test|invalid)|localhost)$/i

/**
 * What the office said, to look for in a new case: every run of words, the names in the logs, and
 * the words it writes as names. `known` is what the repository says already, which is no leak.
 */
export class Office {
  private readonly runs = new Set<string>()
  private readonly senders = new Set<string>()
  private readonly names = new Set<string>()

  constructor(messages: Pick<MessageRow, 'sender' | 'text'>[], known = '') {
    const repository = wordsOf(known)
    const knownWords = new Set(repository)
    const seen = new Map<string, { capital: number; all: number }>()
    for (const text of new Set(messages.map(m => m.text))) {
      const words = wordsOf(text)
      for (let i = 0; i + RUN <= words.length; i++) this.runs.add(words.slice(i, i + RUN).join(' '))
      // a word in the middle of a sentence is a name if it has a capital there
      for (const m of text.matchAll(/(?<=[\p{Ll}\p{N},] )[\p{L}][\p{L}\p{N}]{2,}/gu)) {
        const key = m[0].toLowerCase()
        const count = seen.get(key) ?? { capital: 0, all: 0 }
        count.all++
        if (/^\p{Lu}/u.test(m[0])) count.capital++
        seen.set(key, count)
      }
    }
    // what the repository says too (code, paths, its own docs) an agent quoted from it
    for (let i = 0; i + RUN <= repository.length; i++) this.runs.delete(repository.slice(i, i + RUN).join(' '))
    for (const [word, { capital, all }] of seen) if (capital / all > 0.8 && !knownWords.has(word)) this.names.add(word)
    for (const name of new Set(messages.map(m => m.sender))) if (name.length > 2 && !wordsOf(name).every(w => knownWords.has(w))) this.senders.add(name.toLowerCase())
  }

  /** What must go (`leaks`) and what to look at (`names`: it may only be a word). Lines count from 1. */
  check(lines: { line: number; text: string }[]): { leaks: Leak[]; names: Leak[] } {
    const leaks: Leak[] = []
    const names: Leak[] = []
    for (const { line, text } of lines) {
      const low = text.toLowerCase()
      // a made-up id is mostly zeros
      for (const m of text.matchAll(/(?<!\d)\d{17,20}(?!\d)/g)) if (!m[0].includes('000000')) leaks.push({ line, what: 'a Discord id', found: m[0] })
      for (const m of text.matchAll(/[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g)) if (!NOBODYS.test(m[1]!)) leaks.push({ line, what: 'an email address', found: m[0] })
      for (const m of text.matchAll(/\bhttps?:\/\/([\w.-]+)/g)) if (!NOBODYS.test(m[1]!)) leaks.push({ line, what: 'a web address', found: m[0] })
      for (const name of this.senders) if (new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(low)) leaks.push({ line, what: "a sender's name", found: name })
      // a path is words in a row too, and nobody's sentence
      const words = wordsOf(text.replace(/[\w.-]+(?:\/[\w.-]+){2,}/g, '/'))
      for (let i = 0; i + RUN <= words.length; i++) {
        let to = i
        while (to + RUN <= words.length && this.runs.has(words.slice(to, to + RUN).join(' '))) to++
        if (to === i) continue
        leaks.push({ line, what: 'words someone wrote', found: words.slice(i, to + RUN - 1).join(' ') })
        i = to + RUN - 2
      }
      for (const word of new Set(words)) if (this.names.has(word)) names.push({ line, what: 'a name in the logs', found: word })
    }
    // what must go anyway isn't said twice
    return { leaks, names: names.filter(n => !leaks.some(l => l.line === n.line && l.found.includes(n.found))) }
  }
}

/** The lines to check: of a diff only what it adds, with the line's number in the new file. */
export function addedLines(text: string): { line: number; text: string }[] {
  const lines = text.split('\n')
  if (!/^diff --git |^@@ -/m.test(text)) return lines.map((t, i) => ({ line: i + 1, text: t }))
  const added: { line: number; text: string }[] = []
  let line = 0
  for (const l of lines) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(l)
    if (hunk) line = Number(hunk[1])
    else if (l.startsWith('+') && !l.startsWith('+++ ')) added.push({ line: line++, text: l.slice(1) })
    else if (l.startsWith(' ')) line++
  }
  return added
}

/** Every message since `days` ago (all of them without), one row per mailbox. */
export async function messageRows(store: Pick<Clickhouse, 'rows'>, days?: number): Promise<MessageRow[]> {
  const since = days === undefined ? '' : ` AND ts > now() - INTERVAL ${Math.ceil(days)} DAY`
  return store.rows<MessageRow>(
    `SELECT agent, message_id, toUnixTimestamp64Milli(ts) AS at, chat_id, chat, chat_kind, sender_id, sender, sender_kind, addressed, text, outcome, reminders
     FROM messages FINAL WHERE deleted = 0${since} ORDER BY ts, message_id, agent`,
  )
}

/** What the router decided since `days` ago. */
export async function decisionRows(store: Pick<Clickhouse, 'rows'>, days: number): Promise<Decision[]> {
  return store.rows<Decision>(`SELECT message_id, woke, reason FROM decisions WHERE ts > now() - INTERVAL ${Math.ceil(days)} DAY`)
}
