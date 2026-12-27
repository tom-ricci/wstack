/**
 * Handing messages to the session, and what follows from that: the reminders for messages from
 * people left without an outcome, the digest of what was said that the agent was not woken for,
 * a word in the chat when a turn failed or the session seems stuck, and the presence that shows
 * where the agent is. The rest of the harness (core.ts) decides what is due, and calls `round` at
 * every tick that is not held.
 */

import type { Config } from '@wstack/common/config.ts'
import type { Classifier } from './classify.ts'
import type { CoreOptions } from './core.ts'
import { attr, contextLine, deliveryText, excerpt, place, roleWord } from '@wstack/common/format.ts'
import { AUTOMATIC } from './classify.ts'
import type { Outbox } from './outbox.ts'
import { noteOf, type Row, type Store } from '@wstack/common/store.ts'
import { signedOut } from '@wstack/common/turn-errors.ts'
import { isPerson, type ChannelInfo, type Notification, type Presence, type Transport } from '@wstack/common/types.ts'
import type { SessionWatch } from './watch.ts'

/** How often the presence shown in the member list may change. */
const PRESENCE_EVERY_MS = 20_000
/**
 * How long a message's files may hold up what else there is to hand over while they are read, so
 * that "see this" and the question right after it come in their order. A long voice memo takes
 * minutes: past this the others go first, and it comes when it is ready.
 */
const FILES_HOLD_MS = 10_000
/** How often a person whose voice memo is still being transcribed is shown that something is going on. */
const TYPING_EVERY_MS = 8000
/** A reminder is repeated this many times at most, each after twice the wait of the one before. */
const MAX_NUDGES = 3
/** With plain history, how far back already-seen messages are shown with a delivery. */
const HISTORY_WINDOW_MS = 15 * 60_000

/** What an agent that isn't signed in says, in place of the error its turn ended in. */
function signedOutText(office: string | null): string {
  const how = office ? `: \`/wstack login agent:${office}\`, then \`/wstack restart agent:${office}\`` : ''
  return `(automatic) I'm not signed in any more, so I can't work on anything until an admin signs me in again${how}. I'll say this once here: until then I can only mark messages with ⚠️.`
}

export class Handover {
  private config: Config
  private store: Store
  private transport: Transport
  private emit: (notification: Notification) => void
  private watch: SessionWatch
  private outbox: Outbox
  private who: Classifier
  private channelOf: (id: string) => Promise<ChannelInfo | null>
  private now: () => number
  private log: (line: string) => void
  private previewer: CoreOptions['previewer'] | null
  private report: CoreOptions['report'] | null
  private office: string | null
  /** Whether a message the router gave this agent may be passed on. */
  private passing: boolean
  /** Whether a message is still at the router, its files being read there. */
  private atRouter: (id: string) => boolean
  /** Has a tick made: something is ready to be handed over. */
  private again: () => void
  private filesHoldMs: number
  /** The files being read, or read, of messages not handed over yet. */
  private files = new Map<string, { done: boolean; text: string | null; ready: Promise<void>; held: boolean; typedAt: number }>()
  private presence: { value: string; at: number } = { value: '', at: 0 }
  /** How many digests in a row the agent has done nothing with, and when the agent last acted before the latest. */
  private digests = { ignored: 0, actedAt: 0 }

  constructor(parts: {
    config: Config
    store: Store
    transport: Transport
    emit: (notification: Notification) => void
    watch: SessionWatch
    outbox: Outbox
    who: Classifier
    channelOf: (id: string) => Promise<ChannelInfo | null>
    now: () => number
    log: (line: string) => void
    previewer: CoreOptions['previewer'] | null
    report: CoreOptions['report'] | null
    office: string | null
    passing: boolean
    atRouter: (id: string) => boolean
    again: () => void
    filesHoldMs?: number
  }) {
    this.config = parts.config
    this.store = parts.store
    this.transport = parts.transport
    this.emit = parts.emit
    this.watch = parts.watch
    this.outbox = parts.outbox
    this.who = parts.who
    this.channelOf = parts.channelOf
    this.now = parts.now
    this.log = parts.log
    this.previewer = parts.previewer
    this.report = parts.report
    this.office = parts.office
    this.passing = parts.passing
    this.atRouter = parts.atRouter
    this.again = parts.again
    this.filesHoldMs = parts.filesHoldMs ?? FILES_HOLD_MS
  }

  private get selfId(): string {
    return this.transport.me().id
  }

  /** A channel's name, for the mentions of channels in text the agent reads. */
  private channelName = (id: string): string | null => this.store.channel(id)?.name ?? null

  /** The presence is shown afresh at the next tick, whatever was shown before. */
  resetPresence(): void {
    this.presence = { value: '', at: 0 }
  }

  /**
   * Hands every message whose time has come to the session, reports a failed or stuck session,
   * reminds the agent of messages from people left without an outcome, and keeps the presence
   * current.
   */
  async round(now: number): Promise<void> {
    // one that was shown or deleted meanwhile needs its files no more
    for (const id of this.files.keys()) if (this.store.get(id)?.state !== 'queued') this.files.delete(id)
    // the router has not said yet whom these are for: a long memo is transcribed first
    const due = this.store.due(now).filter(row => !this.atRouter(row.id))
    for (const row of due) this.readFiles(row, now)
    for (const row of due) {
      const files = this.files.get(row.id)
      if (files && !files.done && !files.held) {
        files.held = true
        await Promise.race([files.ready, Bun.sleep(this.filesHoldMs)])
      }
      // shown meanwhile as context of another delivery
      const current = this.store.get(row.id)
      if (!current || current.state !== 'queued') continue
      if (files && !files.done) {
        if (isPerson(row.kind) && now - files.typedAt >= TYPING_EVERY_MS) {
          files.typedAt = now
          void this.transport.typing(row.channelId).catch(() => {})
        }
        continue
      }
      await this.deliver(current)
    }
    await this.reportFailure(now)
    await this.reportStuck(now)
    this.remind(now)
    this.digest(now)
    await this.showPresence(now)
  }

  /**
   * Has a message's files read (previews), if the router did not: every message with files gets
   * them, everywhere. It goes on beside the ticks, and has one made when it is done.
   */
  private readFiles(row: Row, now: number): void {
    if (!this.previewer || this.files.has(row.id) || noteOf(row).previews) return
    const attachments = JSON.parse(row.attachments) as Parameters<NonNullable<CoreOptions['previewer']>>[0]
    if (attachments.length === 0) return
    const files = { done: false, text: null as string | null, ready: Promise.resolve(), held: false, typedAt: now }
    files.ready = this.previewer(attachments)
      .catch(() => null)
      .then(text => {
        Object.assign(files, { done: true, text })
        if (files.held) this.again()
      })
    this.files.set(row.id, files)
  }

  metaOf(row: Row, channel: ChannelInfo | null): Record<string, string> {
    const meta: Record<string, string> = {
      chat_id: row.channelId,
      message_id: row.id,
      sender: attr(row.authorName, 60),
      sender_role: roleWord(row.kind),
      user_id: row.authorId,
      addressed: row.addressed,
      where: attr(place(channel), 120),
      ts: new Date(row.createdAt).toISOString(),
    }
    const program = this.who.programOf(row.authorId, row.channelId)
    if (program) meta.program = program
    if (channel?.serverName) meta.server = attr(channel.serverName, 60)
    if (channel?.tags && channel.kind === 'forum_post' && channel.tags.length > 0) meta.tags = attr(channel.tags.join(', '), 120)
    if (row.replyToId) {
      meta.reply_to_id = row.replyToId
      const target = this.store.get(row.replyToId)
      if (target && target.kind !== 'stranger') {
        meta.reply_to_sender = target.kind === 'self' ? 'you' : attr(target.authorName, 60)
        // the text of a message that failed a turn would fail this one too
        meta.reply_to_text = target.outcome === 'failed' ? '(left out: this message stopped an earlier turn of yours)' : attr(target.content, 200)
      }
    }
    const mentions = (JSON.parse(row.mentions) as { id: string; name: string }[]).map(m => (m.id === this.selfId ? 'you' : m.name))
    if (mentions.length > 0) meta.mentions = attr(mentions.join(', '), 200)
    const attachments = JSON.parse(row.attachments) as { name: string; type: string; size: number }[]
    if (attachments.length > 0) {
      meta.attachment_count = String(attachments.length)
      meta.attachments = attr(attachments.map(a => `${a.name} (${a.type}, ${Math.ceil(a.size / 1024)}KB)`).join('; '), 400)
    }
    if (row.missed) meta.missed = 'true'
    if (row.editedAt) meta.edited = 'true'
    return meta
  }

  private async deliver(row: Row): Promise<void> {
    const channel = await this.channelOf(row.channelId)
    // what was said around it that the session has not seen. what fellow agents said since is
    // the reason a broadcast waits its turn
    const around = this.store.around(row, this.config.timing.contextLimit)
    const after = around.after
    // the conversation the message belongs to, seen or not, so that a message that leans on
    // the one before it ("everyone", "and the other one?") can be read the way it was meant
    const unseen = new Set(around.before.map(r => r.id))
    const seen = this.store
      .recent(row.channelId, this.config.timing.contextLimit + 1)
      // what a failed turn had in front of it stays out: the model that refused it once refuses
      // it every time it is shown again, and the next message in the chat would fail with it. so
      // the messages that failed, and anything seen before the failure
      .filter(r => r.id !== row.id && !unseen.has(r.id) && r.kind !== 'stranger' && r.deleted === 0 && r.outcome !== 'failed')
      .filter(r => r.createdAt <= row.createdAt && row.createdAt - r.createdAt < HISTORY_WINDOW_MS && r.createdAt > this.failedAt())
    const before = [...seen, ...around.before].sort((a, b) => a.createdAt - b.createdAt).slice(-this.config.timing.contextLimit)

    const meta = this.metaOf(row, channel)
    const note = noteOf(row)
    if (note.reading) meta.router_reading = attr(note.reading, 300)
    if (note.loop) meta.loop = attr(note.loop, 300)
    if (note.also) meta.also_for_you = attr(`the router woke you too; it is for ${note.also}, who has it`, 200)
    // a message the router gave this agent may be passed on: say so, since the tool for it is easy to miss
    if (this.passing && note.given) meta.passable = 'yes'
    if (note.passedBy) {
      meta.passed_by = attr(note.passedBy, 80)
      meta.pass_reason = attr(note.passReason ?? '', 300)
    }
    // the files, as the router was shown them; download_attachment has the files themselves
    const previews = note.previews
    let files = previews ? `\n\n[What the router was shown of the files on ${row.authorName}'s message]\n${previews}` : ''
    // a message the router did not read gets the same previews of its files (every message, everywhere)
    const made = this.files.get(row.id)?.text
    this.files.delete(row.id)
    if (!previews && made) files = `\n\n[A preview of the files on ${row.authorName}'s message; download_attachment has the files themselves]\n${made}`
    // one said around it is still being transcribed: its words are not in the text above
    const reading = (r: Row) => this.files.get(r.id)?.done === false
    for (const r of [...before, ...after].filter(reading)) {
      const names = (JSON.parse(r.attachments) as { name: string }[]).map(a => a.name).join(', ')
      files += `\n\n[${r.authorName}'s message ${r.id} (${names}) is still being transcribed. It comes to you, with its words, as soon as that is done: no need to fetch it]`
    }
    this.emit({ content: deliveryText(row, before, after, channel, this.selfId, this.channelName) + files, meta })
    const now = this.now()
    this.store.markDelivered(row.id, now)
    // the note was for this hand-over; that the message may be passed on outlasts it
    this.store.setNote(row.id, note.given ? { given: true } : {})
    this.store.setFact('last_delivery', JSON.stringify({ chatId: row.channelId, messageId: row.id, at: now }))
    for (const r of after) if (r.state === 'queued' && !reading(r)) this.store.setState(r.id, 'context')
    this.store.markShown([...before, ...after].map(r => r.id))
    this.watch.active()

    // agents' chatter needs no outcome; anything from a person, and anything said to this agent, does
    const needsOutcome = isPerson(row.kind) || row.addressed === 'you'
    if (!needsOutcome) this.store.resolve(row.id, 'no_reply_needed', now)
    else if (row.kind !== 'agent') {
      if (this.parkedIds().includes(row.id)) await this.outbox.signal(row, this.config.reactions.parked, false)
      await this.outbox.signal(row, this.config.reactions.seen, true)
      void this.transport.typing(row.channelId).catch(() => {})
    }
  }

  /**
   * A turn that ends in an error leaves the agent silent with nothing to show for it. The hook
   * records the failure; this makes it visible, once: a mark on the message the agent was on,
   * and a line in that chat, so whoever was waiting knows to stop waiting.
   *
   * An agent that isn't signed in fails every turn until an admin signs it in: its line is said once
   * per chat, and the manager told once, until a turn ends well again. The marks go on.
   */
  private async reportFailure(now: number): Promise<void> {
    const session = this.watch.readSession()
    if (session?.state === 'idle' && this.store.getFact('signed_out_said')) this.store.setFact('signed_out_said', '')
    if (!session || session.state !== 'failed') return
    if (this.store.getFact('failure_reported') === String(session.at)) return
    this.store.setFact('failure_reported', String(session.at))
    this.store.setFact('failed_at', String(session.at))
    // the manager decides whether this is cured by a new session, and gives it one
    const out = signedOut(session.error)
    const saidIn = out ? (this.store.getFact('signed_out_said') ?? '').split(' ').filter(Boolean) : []
    if (saidIn.length === 0) this.report?.('failed', session.error)
    // before any chat is known to say it in, the manager has still been told
    if (out && saidIn.length === 0) this.store.setFact('signed_out_said', 'manager')
    const raw = this.store.getFact('last_delivery')
    if (!raw) return
    const last = JSON.parse(raw) as { chatId: string; messageId: string; at: number }
    if (now - last.at > 6 * 60 * 60_000) return
    const row = this.store.get(last.messageId)
    // whatever the agent had in front of it in that turn is closed as failed. left open, it
    // would be reminded of the same message, and a message the model refuses fails every time
    const turnStart = this.store.getFact('failed_turn_start')
    for (const open of this.store.open()) {
      if (open.id === last.messageId || (turnStart && (open.deliveredAt ?? 0) >= Number(turnStart) - 2000)) {
        this.store.resolve(open.id, 'failed', now)
        await this.outbox.signal(open, this.config.reactions.seen, false)
      }
    }
    try {
      if (row && row.kind !== 'self') await this.transport.react(last.chatId, last.messageId, '⚠️')
      if (saidIn.includes(last.chatId)) return
      if (out) {
        await this.outbox.notice(last.chatId, { text: signedOutText(this.office) }, last.messageId)
        this.store.setFact('signed_out_said', [...new Set(['manager', ...saidIn, last.chatId])].join(' '))
        return
      }
      await this.outbox.notice(
        last.chatId,
        { text: `(automatic) My last turn ended in an error before I finished${session.error ? `: ${excerpt(session.error, 200)}` : ''}. ${this.report ? 'I have stopped. If a new session will cure it, I will be given one shortly and will say so here.' : 'I have stopped and will not continue on my own. Send me a message to have me try again.'}` },
        last.messageId,
      )
    } catch (e) {
      this.log(`could not report a failed turn: ${e}`)
    }
  }

  /**
   * Tells people when the agent may be stuck: a session that was handed something and has shown no
   * activity since. It is said once.
   */
  private async reportStuck(now: number): Promise<void> {
    const raw = this.store.getFact('last_delivery')
    if (!raw) return
    const last = JSON.parse(raw) as { chatId: string; messageId: string; at: number }
    const quiet = this.watch.quietFor(now)
    if (quiet === 0) return
    const key = `quiet:${this.watch.lastSign()}`
    const text = `(automatic) I was handed a message ${Math.round(quiet / 60_000)} minutes ago and have shown no activity since. My turn may have ended without my answering. Someone may need to look at my session.`
    if (this.store.getFact('stuck_reported') === key) return
    this.store.setFact('stuck_reported', key)
    try {
      const row = this.store.get(last.messageId)
      if (row && row.kind !== 'self') await this.transport.react(last.chatId, last.messageId, '⚠️')
      await this.outbox.notice(last.chatId, { text }, last.messageId)
    } catch (e) {
      this.log(`could not report a stuck session: ${e}`)
    }
  }

  /**
   * Said once by a session that was started afresh in place of one that could not go on, in the
   * chat where the old one stopped: people there should know it no longer remembers the talk.
   */
  async announceFreshStart(marker: string): Promise<void> {
    if (this.store.getFact('fresh_announced') === marker) return
    this.store.setFact('fresh_announced', marker)
    const raw = this.store.getFact('last_delivery')
    if (!raw) return
    const last = JSON.parse(raw) as { chatId: string; messageId: string }
    const reason = marker.slice(marker.indexOf(':') + 1) || 'a restart'
    try {
      await this.outbox.notice(
        last.chatId,
        { text: `(automatic) I am back with a fresh session, started because ${reason}. I no longer remember our earlier conversation; the record of messages is intact, and the message that stopped me is marked ⚠️ and will not be retried. Ask again if you were waiting on me.` },
        last.messageId,
      )
    } catch (e) {
      this.log(`could not announce the fresh start: ${e}`)
    }
  }

  /**
   * Hands over, in one bundle, what was said in this agent's chats that it was not woken for.
   * Without this an agent only learns of such messages when it is next addressed in the same
   * chat, which may be never: a message that went to the wrong agent, or one that everyone took
   * to be someone else's, would sit unseen by the one agent who could have dealt with it.
   */
  private digest(now: number): void {
    const base = this.config.timing.digestMs
    if (base <= 0) return
    // an agent that keeps finding nothing in its digests gets them less often, up to eight
    // times the wait; one that acts gets them at the usual pace again
    if (this.watch.lastToolAt > this.digests.actedAt) this.digests = { ignored: 0, actedAt: this.watch.lastToolAt }
    const wait = base * 2 ** Math.min(this.digests.ignored, 3)
    const rows = this.store.unshownContext(60)
    if (rows.length === 0 || now - rows[0]!.createdAt < wait) return
    this.digests.ignored++
    // a fellow agent's message can name this agent and still be here: held back in a loop, or past the hour's limit (classify.ts)
    const naming = rows.filter(r => r.addressed === 'you' && r.kind === 'agent' && !AUTOMATIC.test(r.content))
    const parts: string[] = [
      ...(naming.length === 0
        ? ['[Digest] Said in your chats since you last looked. None of it was addressed to you and none of it needs an outcome from you.']
        : [
            `[Digest] Said in your chats since you last looked. ${naming.length === 1 ? 'One message names you' : `${naming.length} messages name you`} (id ${naming.map(r => r.id).join(', ')}): not handed to you on its own because agents had talked there for a long time with no person speaking, which is how a loop looks.`,
            'If one asks you for something new, read it in full with fetch_messages (it may be cut short here) and see to it. If you were only going back and forth, leave it. The rest was not addressed to you, and nothing here needs an outcome from you.',
          ]),
      'Read it as you would catch up on a channel: if something concerns your work, or was meant for you and went to someone else, act on it. Otherwise do nothing.',
    ]
    const chats = [...new Set(rows.map(r => r.channelId))]
    for (const chat of chats) {
      parts.push('', `${place(this.store.channel(chat))} (chat_id ${chat}):`)
      for (const row of rows.filter(r => r.channelId === chat)) parts.push(`${contextLine(row, this.selfId, this.channelName)}  (id: ${row.id})`)
    }
    this.store.markShown(rows.map(r => r.id))
    this.emit({ content: parts.join('\n'), meta: { kind: 'digest', messages: String(rows.length), chats: String(chats.length) } })
    this.watch.active()
  }

  /** When a turn last failed: the history shown with a delivery starts after it. */
  failedAt(): number {
    return Number(this.store.getFact('failed_at') ?? 0)
  }

  private remind(now: number): void {
    const session = this.watch.session(now)
    // a session that has gone quiet may have ended its turn unannounced: a reminder then wakes it
    // never while it is stopped on a failure: a reminder would only set off the same failure again
    if (session.state === 'failed') return
    if (session.state !== 'idle' && this.watch.quietFor(now) === 0) return
    for (const row of this.store.open()) {
      if (!isPerson(row.kind)) continue
      // again after twice as long each time, and then no more
      if (row.nudges >= MAX_NUDGES || !row.deliveredAt) continue
      const wait = this.config.timing.nudgeAfterMs * 2 ** row.nudges
      if (now - Math.max(row.deliveredAt, row.nudgedAt ?? 0) < wait) continue
      this.store.countNudge(row.id, now)
      const minutes = Math.round((now - row.deliveredAt) / 60_000)
      this.emit({
        content:
          `[Reminder] This message from ${row.authorName} has had no outcome for ${minutes} minutes:\n` +
          `"${excerpt(row.content, 300)}"\n` +
          `Reply to it, or call mark with message_id ${row.id} (done, or no_reply_needed) so they can see it was handled.`,
        meta: { ...this.metaOf(row, this.store.channel(row.channelId)), kind: 'reminder' },
      })
      this.watch.active()
    }
  }

  private parkedIds(): string[] {
    try {
      return JSON.parse(this.store.getFact('parked_ids') ?? '[]') as string[]
    } catch {
      return []
    }
  }

  /** A tick while the session is held: what waits is marked parked, and the presence says why. */
  async parkedTick(now: number, why: string): Promise<void> {
    const marked = new Set(this.parkedIds())
    const waiting = this.store.due(now).filter(r => !marked.has(r.id) && r.kind !== 'agent' && r.kind !== 'self')
    for (const row of waiting) {
      marked.add(row.id)
      await this.outbox.signal(row, this.config.reactions.parked, true)
    }
    if (waiting.length > 0) this.store.setFact('parked_ids', JSON.stringify([...marked].slice(-500)))
    const value = `idle|${why}`
    if (value === this.presence.value) return
    this.presence = { value, at: now }
    try {
      await this.transport.setPresence({ status: 'idle', text: why })
    } catch (e) {
      this.log(`presence failed: ${e}`)
    }
  }

  private async showPresence(now: number): Promise<void> {
    const session = this.watch.session(now)
    const waiting = this.openForPeople().length
    let presence: Presence
    const quiet = this.watch.quietFor(now)
    if (session.state === 'failed') presence = { status: 'idle', text: 'Stopped: last turn failed' }
    else if (quiet > 0) presence = { status: 'idle', text: `No sign of life for ${Math.round(quiet / 60_000)} min` }
    else if (session.state === 'working') presence = { status: 'dnd', text: waiting > 1 ? `Working · ${waiting} messages open` : 'Working' }
    else if (waiting > 0) presence = { status: 'idle', text: `${waiting} message${waiting === 1 ? '' : 's'} open` }
    else presence = { status: 'online', text: 'Available' }
    const value = `${presence.status}|${presence.text}`
    if (value === this.presence.value || now - this.presence.at < PRESENCE_EVERY_MS) return
    this.presence = { value, at: now }
    try {
      await this.transport.setPresence(presence)
    } catch (e) {
      this.log(`presence failed: ${e}`)
    }
  }

  /** Messages from people still open. */
  openForPeople(): Row[] {
    return this.store.open().filter(r => isPerson(r.kind))
  }
}
