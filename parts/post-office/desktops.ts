/**
 * The agents' desktops (parts/desktop), as far as the admins go: the cards an agent asks them with
 * when a site needs a person (desktop_help), and before it does anything there that others see or
 * that can't be undone (desktop_confirm).
 *
 * A card goes to every admin's DMs from the office bot, with what the agent wrote and a picture of
 * its screen at that moment, taken by its desk and not by the agent. The first answer counts, and
 * reaches the agent as a message of its own, kept until it takes it: that may be hours later, in
 * another conversation, so it says again what was asked. An agent has one card open at a time, since
 * it has one screen: asking again withdraws the card before, so nobody approves what is no longer
 * there.
 */

import type { AskSpec, People, Question } from './people.ts'

export type Kind = 'help' | 'confirm'

/** An admin's answer, for the agent's mailbox to hand over. */
export type DesktopAnswer = { by: { id: string; name: string }; decision: string; text: string }

export type DesktopsOptions = {
  people: Pick<People, 'askAdmins'>
  /** The agents with a desktop, by id. */
  agents: string[]
  /** The admins can open them (desktop.publicUrl). */
  open: boolean
  /** An agent's name, for its cards. */
  name: (id: string) => string
}

/** The longest text a card shows of what the agent wrote. */
const MAX_TEXT = 1500

const PREFIX = 'desktop:'

export class Desktops {
  constructor(private readonly options: DesktopsOptions) {}

  /** What this agent's desktop offers, or null when it has none. */
  of(id: string): { open: boolean } | null {
    return this.options.agents.includes(id) ? { open: this.options.open } : null
  }

  /** Puts a card before the admins. What the agent is told. */
  async ask(id: string, kind: Kind, text: string, picture: Uint8Array | null): Promise<string> {
    const what = text.trim()
    if (!what) throw new Error(kind === 'help' ? 'say what you need done' : "say what you're about to do")
    if (what.length > MAX_TEXT) throw new Error(`keep it under ${MAX_TEXT} characters: the admin reads it on a card`)
    if (!picture) throw new Error('there is no picture of your desktop to show with it')
    await this.options.people.askAdmins(PREFIX + id, this.card(id, kind, what), picture)
    return (
      "The card is with the admins, with a picture of your screen as it is now. Their answer comes as a message of its own (kind=\"desktop_answer\"), maybe hours from now. " +
      (kind === 'confirm' ? "Don't do it before then. " : '') +
      'Leave that page open as it is, and get on with something else meanwhile. Asking again replaces this card.'
    )
  }

  private card(id: string, kind: Kind, what: string): AskSpec {
    const name = this.options.name(id)
    const open = this.options.open ? [{ label: 'Open desktop', desktop: id }] : []
    return kind === 'help'
      ? {
          title: `${name} needs you at its desktop`,
          body: what,
          buttons: [...open, { id: 'done', label: 'Done', style: 'success' }, { id: 'no', label: "Can't do it", style: 'secondary' }],
          review: { text: '', choice: 'note', label: 'Answer in words', style: 'secondary', title: `Tell ${name}`, field: 'Your answer' },
        }
      : {
          title: `${name} asks before it does this`,
          body: what,
          buttons: [{ id: 'approve', label: 'Approve', style: 'success' }, { id: 'deny', label: 'Deny', style: 'danger' }, ...open],
          review: { text: '', choice: 'note', label: 'Deny and say why', style: 'secondary', title: `Tell ${name}`, field: 'What it should do instead' },
        }
  }

  /** What an answered card says to the agent that asked, or null when it isn't one of these. */
  static answered(program: string, spec: AskSpec, question: Question): { agent: string; answer: DesktopAnswer } | null {
    const a = question.answer
    if (!program.startsWith(PREFIX) || !a) return null
    const asked = `You had asked:\n${spec.body ?? ''}`
    const confirm = (spec.buttons ?? []).some(b => 'id' in b && b.id === 'approve')
    const say = (decision: string, head: string): DesktopAnswer => ({ by: a.by, decision, text: `${head}\n\n${asked}` })
    const answer = confirm
      ? a.choice === 'approve'
        ? say(
            'approved',
            `${a.by.name} approved it. Check that the page is still as it was when you asked, then do exactly that, once. Anything else, or anything more, needs a card of its own.`,
          )
        : say('denied', `${a.by.name} said no: don't do it.${a.text ? ` They wrote:\n${a.text}` : ''}`)
      : a.choice === 'done'
        ? say('done', `${a.by.name} has done it on your desktop. Look at the page as it is now, and carry on.`)
        : a.choice === 'no'
          ? say('declined', `${a.by.name} can't do it. Find another way, or say on Discord what is stuck.`)
          : say('answered', `${a.by.name} answered:\n${a.text ?? ''}`)
    return { agent: program.slice(PREFIX.length), answer }
  }
}
