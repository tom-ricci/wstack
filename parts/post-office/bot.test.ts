import { describe, expect, test } from 'bun:test'
import { answerButtons, brandingForm, brandingModal, buttons, cardMessage, commandServers, commands, form, press, programMessage, respond, statusLines, submit, type BotDeps, type Ops } from './bot.ts'
import { createManager, DeskAway, type ManagedAgent, type Runner } from './manager.ts'

function fakeOps() {
  const done: string[] = []
  const ops: Ops = {
    agents: () => [{ id: 'ada', name: 'Ada' }, { id: 'bo', name: 'Bo' }],
    restart: async n => (done.push(`restart ${n}`), { action: 'restarted' }),
    fresh: async (n, r) => (done.push(`fresh ${n} (${r})`), { action: 'started afresh' }),
    stop: async n => (done.push(`stop ${n}`), { action: 'stopped' }),
    start: async n => (done.push(`start ${n}`), { action: 'started' }),
    stopAll: async () => (done.push('stop all'), { action: 'stopped', stopped: ['Ada', 'Bo'] }),
    startAllAgain: async () => void done.push('start all'),
    status: async () => [
      { id: 'ada', name: 'Ada', running: true, lastReport: { agent: '101', event: 'failed', at: 1_000_000 - 120_000 }, freshStarts: 1, mailbox: { linked: true, parked: false, open: 2, session: 'working' } },
      { id: 'bo', name: 'Bo', running: false, lastReport: null, freshStarts: 0 },
    ],
    logs: async (n, lines) => (done.push(`logs ${n} ${lines}`), n === 'bo' ? { action: 'read', name: 'Bo', text: '' } : { action: 'read', name: 'Ada', text: 'line 1\nline 2\n' }),
    login: async n => {
      done.push(`login ${n}`)
      if (n === 'bo') throw new DeskAway("Bo's desk is not linked just now (it may be restarting)")
      if (n === 'hal') return { action: 'waiting for the code to be entered', name: 'Hal', url: 'https://auth.openai.com/codex/device', code: 'WQ4H-35VUX' }
      return { action: 'waiting for the code', name: 'Ada', url: 'https://claude.example/oauth/authorize?x' }
    },
    loginCode: async (n, code) => (done.push(`code ${n} ${code}`), n === 'hal' ? (done.filter(d => d === 'code hal ').length > 1 ? { action: 'signed in', ok: true, message: 'signed in with ChatGPT', pairing: { code: 'K7QP-2M9X', expiresAt: 1_800_000_600_000, device: 'agent-hal-0' } } : { action: 'not signed in', ok: false, message: 'not signed in yet: enter the code on the page, then try again' }) : code === 'good' ? { action: 'signed in', ok: true, message: 'Login successful.' } : { action: 'not signed in', ok: false, message: 'Invalid code' }),
    signingKeys: async () => [
      { id: 'ada', name: 'Ada', key: 'ssh-ed25519 AAAA ada' },
      { id: 'bo', name: 'Bo', key: null, error: "Bo's desk is not linked just now" },
    ],
    desktop: async n => {
      done.push(`desktop ${n}`)
      if (n === 'bo') throw new Error("this agent's desktop can't be opened from outside (desktop.publicUrl in the chart)")
      return { action: 'desktop link', name: 'Ada', url: 'https://desktop-ada.example.com/#token=ff&scope=control', expiresAt: 1_800_000_600_000 }
    },
    pairDevice: async n => {
      done.push(`pair ${n}`)
      if (n === 'hal') return { action: 'pairing code', name: 'Hal', code: 'K7QP-2M9X', expiresAt: 1_800_000_600_000, device: 'agent-hal-0' }
      return { action: 'Remote Control is off for this agent (remoteControl in the chart)', name: 'Ada', off: 'Remote Control is off for this agent (remoteControl in the chart)' }
    },
  }
  const deps: BotDeps = { ops, admins: ['admin1'] }
  return { deps, done }
}

describe('the office bot', () => {
  test("desktop: a link for the admin who asks, from the command or a card's button", async () => {
    const { deps, done } = fakeOps()
    for (const r of [await respond(deps, 'admin1', 'Sam', 'desktop', { agent: 'ada' }), await press(deps, 'admin1', 'Sam', 'desktop-open:ada')]) {
      expect(r.reply).toContain("opens Ada's desktop until")
      expect(r.reply).toContain('<t:1800000600:t>')
      expect(r.links).toEqual([["Open Ada's desktop", 'https://desktop-ada.example.com/#token=ff&scope=control']])
      // whoever has the link gets in: it isn't in the ops channel
      expect(r.log).toBe("Sam opened Ada's desktop")
    }
    expect((await respond(deps, 'admin1', 'Sam', 'desktop', { agent: 'bo' })).reply).toContain('desktop.publicUrl')
    expect((await press(deps, 'someone', 'Mallory', 'desktop-open:ada')).reply).toContain('Only the admins')
    expect(done).toEqual(['desktop ada', 'desktop ada', 'desktop bo'])
    // the command is there when a desktop can be opened, for the agents that have one
    const named = (desktops: string[]) => commands(deps.ops.agents(), false, false, desktops)[0]!.options.find(o => o.name === 'desktop')
    expect(named([])).toBeUndefined()
    expect(JSON.stringify(named(['bo']))).toContain('"choices":[{"name":"Bo","value":"bo"}]')
  })

  test('only admins get anything done, by command, button or form', async () => {
    const { deps, done } = fakeOps()
    expect((await respond(deps, 'someone', 'Mallory', 'stop', { agent: 'all' })).reply).toContain('Only the admins')
    expect((await respond(deps, 'someone', 'Mallory', 'logs', { agent: 'ada' })).reply).toContain('Only the admins')
    expect((await press(deps, 'someone', 'Mallory', 'restart:ada')).reply).toContain('Only the admins')
    expect(form(deps, 'someone', 'login-code:ada')).toBeNull()
    expect((await submit(deps, 'someone', 'Mallory', 'login-code:ada', 'good')).reply).toContain('Only the admins')
    expect(done).toEqual([])
  })

  test("a login that runs out: its button starts the sign-in, and the restart it needs comes with the answer", async () => {
    const { deps, done } = fakeOps()
    expect((await press(deps, 'admin1', 'Sam', 'login:ada')).buttons).toEqual([['login-code:ada', 'Enter code']])
    expect((await submit(deps, 'admin1', 'Sam', 'login-code:ada', 'good')).buttons).toEqual([['restart:ada', 'Restart']])
    expect((await press(deps, 'someone', 'Mallory', 'login:ada')).reply).toContain('Only the admins')
    expect(done).toEqual(['login ada', 'code ada good'])
    const rows = answerButtons({ buttons: Array.from({ length: 7 }, (_, i): [string, string] => [`login:a${i}`, `Sign a${i} in`]) })
    expect(rows.map(r => r.components.length)).toEqual([5, 2])
    const ada = { id: 'ada', name: 'Ada', running: true, lastReport: null, freshStarts: 0 }
    expect(statusLines([{ ...ada, loginExpiresAt: 2_000_000 }], 1_000_000)).toBe('**Ada**: running, login runs out <t:2000:R>')
    expect(statusLines([{ ...ada, loginExpiresAt: 2_000_000 }], 3_000_000)).toBe('**Ada**: running, login ran out <t:2000:R>')
  })

  test('status shows each agent with what the post office knows of it', async () => {
    const { deps } = fakeOps()
    const { reply } = await respond(deps, 'admin1', 'Sam', 'status', {}, 1_000_000)
    expect(reply).toBe('**Ada**: running, linked, session working, 2 open, last report: failed 2m ago, 1 fresh start this hour\n**Bo**: stopped')
  })

  test('each command does its one thing and says so in the ops log', async () => {
    const { deps, done } = fakeOps()
    expect(await respond(deps, 'admin1', 'Sam', 'restart', { agent: 'ada' })).toEqual({ reply: 'ada: restarted', log: 'Sam restarted ada: restarted' })
    expect((await respond(deps, 'admin1', 'Sam', 'fresh', { agent: 'bo', reason: 'stuck on a loop' })).log).toBe('Sam started bo afresh (stuck on a loop): started afresh')
    await respond(deps, 'admin1', 'Sam', 'stop', { agent: 'bo' })
    await respond(deps, 'admin1', 'Sam', 'start', { agent: 'bo' })
    expect((await respond(deps, 'admin1', 'Sam', 'stop', { agent: 'all' })).reply).toBe('stopped: Ada, Bo')
    await respond(deps, 'admin1', 'Sam', 'start', { agent: 'all' })
    expect(done).toEqual(['restart ada', 'fresh bo (Sam: stuck on a loop)', 'stop bo', 'start bo', 'stop all', 'start all'])
  })

  test('logs come as a file', async () => {
    const { deps, done } = fakeOps()
    expect(await respond(deps, 'admin1', 'Sam', 'logs', { agent: 'ada' })).toEqual({
      reply: "The last 100 lines of Ada's log:",
      file: { name: 'ada.log', text: 'line 1\nline 2\n' },
      log: "Sam read Ada's log",
    })
    expect((await respond(deps, 'admin1', 'Sam', 'logs', { agent: 'bo', lines: '20' })).reply).toBe("Bo's log is empty.")
    expect(done).toEqual(['logs ada 100', 'logs bo 20'])
  })

  test("a Codex agent's sign-in: the link and the code to type there, then Done until it is signed in", async () => {
    const { deps, done } = fakeOps()
    const started = await respond(deps, 'admin1', 'Sam', 'login', { agent: 'hal' })
    expect(started.reply).toContain('https://auth.openai.com/codex/device')
    expect(started.reply).toContain('**WQ4H-35VUX**')
    expect(started.buttons).toEqual([['login-done:hal', 'Done']])
    // no form: the code isn't sent back
    expect(form(deps, 'admin1', 'login-done:hal')).toBeNull()
    const early = await press(deps, 'admin1', 'Sam', 'login-done:hal')
    expect(early.reply).toBe('hal: not signed in yet: enter the code on the page, then try again')
    expect(early.buttons).toEqual([['login-done:hal', 'Done']])
    const signed = await press(deps, 'admin1', 'Sam', 'login-done:hal')
    expect(signed.reply).toContain('hal is signed in (signed in with ChatGPT)')
    expect(signed.reply).toContain('/wstack restart agent:hal')
    // with Remote Control: the code to pair a phone, as it signs in
    expect(signed.reply).toContain('**K7QP-2M9X**')
    expect(signed.reply).toContain('/wstack pair agent:hal')
    expect((await press(deps, 'someone', 'Mallory', 'login-done:hal')).reply).toContain('Only the admins')
    expect(done).toEqual(['login hal', 'code hal ', 'code hal '])
  })

  test('a sign-in: the link, a button for the code, the code in a form, and the restart it needs', async () => {
    const { deps, done } = fakeOps()
    const started = await respond(deps, 'admin1', 'Sam', 'login', { agent: 'ada' })
    expect(started.reply).toContain('https://claude.example/oauth/authorize?x')
    expect(started.buttons).toEqual([['login-code:ada', 'Enter code']])
    expect(started.log).toBe('Sam started a sign-in for Ada')
    expect(form(deps, 'admin1', 'login-code:ada')).toEqual({ id: 'login-code:ada', title: 'Sign ada in', label: 'The code from the sign-in page', short: true })
    expect((await submit(deps, 'admin1', 'Sam', 'login-code:ada', ' bad ')).reply).toBe('ada: Invalid code')
    const signed = await submit(deps, 'admin1', 'Sam', 'login-code:ada', 'good')
    expect(signed.reply).toContain('ada is signed in')
    expect(signed.reply).toContain('/wstack restart agent:ada')
    expect(signed.log).toBe('Sam signed ada in')
    // a desk that is not there says why
    expect((await respond(deps, 'admin1', 'Sam', 'login', { agent: 'bo' })).reply).toBe("bo: could not: Bo's desk is not linked just now (it may be restarting)")
    expect(done).toEqual(['login ada', 'code ada bad', 'code ada good', 'login bo'])
  })

  test("pairing a phone with a Codex agent's Remote Control: the code, and until when it works", async () => {
    const { deps, done } = fakeOps()
    const paired = await respond(deps, 'admin1', 'Sam', 'pair', { agent: 'hal' })
    expect(paired.reply).toContain('**K7QP-2M9X**')
    expect(paired.reply).toContain('<t:1800000600:t>')
    expect(paired.reply).toContain('"agent-hal-0"')
    expect(paired.log).toBe("Sam asked for a code to pair a device with Hal's Remote Control")
    expect((await respond(deps, 'admin1', 'Sam', 'pair', { agent: 'ada' })).reply).toBe('ada: Remote Control is off for this agent (remoteControl in the chart)')
    expect((await respond(deps, 'someone', 'Mallory', 'pair', { agent: 'hal' })).reply).toContain('Only the admins')
    expect(done).toEqual(['pair hal', 'pair ada'])
  })

  test("signing keys: each agent's, and a file of the ones there are", async () => {
    const { deps } = fakeOps()
    const r = await respond(deps, 'admin1', 'Sam', 'signing-keys', {})
    expect(r.reply).toBe("**Ada** (ada): `ssh-ed25519 AAAA ada`\n**Bo** (bo): not asked: Bo's desk is not linked just now")
    expect(r.file).toEqual({ name: 'signing-keys.txt', text: 'ada ssh-ed25519 AAAA ada\n' })
  })

  test('/wstack apply is independent of setup and sends a long report as a file', async () => {
    const { deps } = fakeOps()
    expect((await respond(deps, 'admin1', 'Sam', 'apply', {})).reply).toContain('does not manage')
    const names = commands(deps.ops.agents(), true, true)[0]!.options.map(s => s.name)
    expect(names).toContain('setup')
    expect(names).toContain('apply')
    const lines = Array.from({ length: 120 }, (_, i) => `server: made #topic-${i}`)
    const answer = await respond({ ...deps, layout: { apply: async () => lines } }, 'admin1', 'Sam', 'apply', {})
    expect(answer.file).toEqual({ name: 'server-layout.txt', text: lines.join('\n') })
    expect(answer.log).toBeUndefined()
  })

  test("a notice's buttons do what they say", async () => {
    const { deps, done } = fakeOps()
    const row = buttons('Ada', ['restart', 'fresh'])[0]!.toJSON() as { components: { custom_id: string; label: string }[] }
    expect(row.components.map(c => [c.custom_id, c.label])).toEqual([['restart:Ada', 'Restart'], ['fresh:Ada', 'Fresh start']])
    await press(deps, 'admin1', 'Sam', 'restart:Ada')
    await press(deps, 'admin1', 'Sam', 'fresh:Ada')
    expect(done).toEqual(['restart Ada', 'fresh Ada (Sam asked for a fresh start)'])
  })

  test('one /wstack command, its subcommands offering the agents by id, and all only where it makes sense', () => {
    const defs = commands([{ id: 'ada', name: 'Ada' }, { id: 'bo', name: 'Bo' }])
    expect(defs.map(d => d.name)).toEqual(['wstack'])
    const subs = defs[0]!.options
    expect(subs.map(s => s.name)).toEqual(['status', 'restart', 'fresh', 'stop', 'start', 'logs', 'login', 'pair', 'signing-keys'])
    const choices = (name: string) => ((subs.find(s => s.name === name)!.options[0] as { choices: { name: string; value: string }[] }).choices)
    expect(choices('restart')).toEqual([{ name: 'Ada', value: 'ada' }, { name: 'Bo', value: 'bo' }])
    expect(choices('stop').map(c => c.value)).toEqual(['ada', 'bo', 'all'])
    expect(choices('logs').map(c => c.value)).toEqual(['ada', 'bo'])
  })

  test("/wstack setup, when the office sets up its agents' bots: how one stands, a button for its look, its invite link", async () => {
    const { deps } = fakeOps()
    expect(commands(deps.ops.agents())[0]!.options.map(s => s.name)).not.toContain('setup')
    expect((await respond(deps, 'admin1', 'Sam', 'setup', { agent: 'ada' })).reply).toContain('does not set up')
    const ops: Ops = Object.assign(Object.create(deps.ops) as Ops, {
      setup: async (n: string) => (n === 'ada' ? { action: 'set up', name: 'Ada', text: 'Its settings are as the office wants them.', invite: 'https://discord.com/oauth2/authorize?client_id=a1' } : { action: `no agent ${n} here` }),
      branding: (n: string) => (n === 'ada' ? { name: 'Ada', description: 'Old.' } : null),
    })
    const setup = { ops, admins: ['admin1'] }
    expect(commands(ops.agents(), true)[0]!.options.map(s => s.name)).toContain('setup')
    expect(await respond(setup, 'admin1', 'Sam', 'setup', { agent: 'ada' })).toEqual({
      reply: "**Ada's bot**\nIts settings are as the office wants them.",
      buttons: [['setup-brand:ada', 'Name and look']],
      links: [['Invite it', 'https://discord.com/oauth2/authorize?client_id=a1']],
    })
    expect((await respond(setup, 'admin1', 'Sam', 'setup', { agent: 'zed' })).reply).toBe('zed: no agent zed here')
    expect(brandingForm(setup, 'admin1', 'setup-brand:ada')).toEqual({ id: 'setup-brand:ada', agent: 'ada', name: 'Ada', description: 'Old.' })
    expect(brandingForm(setup, 'someone', 'setup-brand:ada')).toBeNull()
    expect(brandingForm(setup, 'admin1', 'setup-brand:zed')).toBeNull()
    expect(brandingForm(setup, 'admin1', 'login-code:ada')).toBeNull()
    // what Discord is sent: two text fields, two optional image uploads
    const modal = brandingModal(brandingForm(setup, 'admin1', 'setup-brand:ada')!).toJSON() as any
    expect(modal.custom_id).toBe('setup-brand:ada')
    expect(modal.components.map((l: any) => [l.type, l.label, l.component.type, l.component.custom_id, l.component.required])).toEqual([
      [18, 'Name', 4, 'name', false],
      [18, 'Description', 4, 'description', false],
      [18, 'Profile picture', 19, 'picture', false],
      [18, 'Banner', 19, 'banner', false],
    ])
    expect(modal.components[0].component.value).toBe('Ada')
    expect(modal.components[2].component).toMatchObject({ min_values: 0, max_values: 1, file_types: ['image'] })
  })

  test("a program's card: its buttons while open, its outcome and links after", () => {
    // an agent's desktop: the picture is the card's, and its button answers nothing
    const desk = cardMessage({ id: 'ask-0123456789', title: 'Ada needs you', body: '', status: 'open', buttons: [{ label: 'Open desktop', desktop: 'ada' }, { id: 'done', label: 'Done' }] }, true)
    expect(desk.embeds[0]!.toJSON().image?.url).toBe('attachment://picture.png')
    expect(desk.components[0]!.toJSON().components.map(c => 'custom_id' in c && c.custom_id)).toEqual(['desktop-open:ada', 'ask:ask-0123456789:done'])
    const open = cardMessage({
      id: 'ask-0123456789',
      title: 'Run this?',
      body: 'a request',
      status: 'open',
      buttons: [{ id: 'deny', label: 'Deny', style: 'danger' }, { label: 'Open', url: 'https://github.example/1' }],
      review: { text: 'the prompt', choice: 'approve' },
    })
    const row = open.components[0]!.toJSON() as { components: { custom_id?: string; url?: string; label: string }[] }
    expect(row.components.map(c => c.custom_id ?? c.url)).toEqual(['ask:ask-0123456789:deny', 'https://github.example/1', 'ask-review:ask-0123456789'])
    expect(open.embeds[0]!.toJSON()).toMatchObject({ title: 'Run this?', description: 'a request', footer: { text: 'ask-0123456789' } })
    const done = cardMessage({ id: 'ask-0123456789', title: 'Run this?', body: 'a request', status: 'answered', outcome: '**Deny**, by Sam', buttons: [{ id: 'deny', label: 'Deny' }, { label: 'Open', url: 'https://github.example/1' }] })
    expect((done.components[0]!.toJSON() as { components: unknown[] }).components).toHaveLength(1)
    expect(done.embeds[0]!.toJSON().description).toBe('a request\n\n**Deny**, by Sam')
  })

  test("a card's Review opens a form with its text, for admins, while it is open", () => {
    const { deps } = fakeOps()
    const people = { review: (id: string) => (id === 'ask-open' ? { text: 'the prompt', title: 'Review the prompt' } : null) }
    expect(form(deps, 'admin1', 'ask-review:ask-open', people)).toEqual({ id: 'ask-review:ask-open', title: 'Review the prompt', label: 'Edit it if you like, then send', value: 'the prompt' })
    expect(form(deps, 'admin1', 'ask-review:ask-done', people)).toBeNull()
  })
})

describe('the manager behind the bot', () => {
  const agents: ManagedAgent[] = [{ id: '101', name: 'Ada' }]
  const runner = (calls: string[]): Runner => ({
    running: async () => true,
    start: async (a, fresh) => void calls.push(`${fresh ? 'fresh' : 'start'} ${a.name}`),
    stop: async a => void calls.push(`stop ${a.name}`),
  })

  test("an admin's fresh start asks the agent itself when it can be asked, else goes to the runner", async () => {
    const calls: string[] = []
    const asked: string[] = []
    const m = createManager({ agents, port: 0, model: 'x' } as never, runner(calls), () => {}, {
      askFresh: async (a, reason) => (asked.push(`${a.name}: ${reason}`), true),
    })
    expect(await m.fresh('ada', 'Sam asked')).toEqual({ action: 'started afresh' })
    expect(asked).toEqual(['Ada: Sam asked'])
    expect(calls).toEqual([])
  }, 10_000)

  test('a failed turn that a fresh start does not cure becomes a notice with buttons', async () => {
    const notices: unknown[] = []
    const m = createManager({ agents, port: 0, model: 'x' } as never, runner([]), () => {}, { notice: n => void notices.push(n) })
    await m.report({ agent: '101', event: 'failed', error: 'tool crashed' })
    expect(notices).toEqual([{ agent: '101', name: 'Ada', text: "Ada's turn failed: tool crashed", actions: ['restart', 'fresh'] }])
  })

  test('a turn that failed for want of a login says to sign the agent in again', async () => {
    const notices: { text: string; actions: string[] }[] = []
    const m = createManager({ agents, port: 0, model: 'x' } as never, runner([]), () => {}, { notice: n => void notices.push(n as never) })
    await m.report({ agent: '101', event: 'failed', error: 'failed: unexpected status 401 Unauthorized (unauthorized)' })
    await m.report({ agent: '101', event: 'failed', error: 'error_during_execution: OAuth token has expired. Please run /login' })
    expect(notices).toHaveLength(2)
    for (const n of notices) {
      expect(n.text).toContain("Ada isn't signed in")
      expect(n.text).toContain('/wstack login agent:101')
      expect(n.actions).toEqual(['restart'])
    }
  })

  test('stop and start one agent by name', async () => {
    const calls: string[] = []
    const m = createManager({ agents, port: 0, model: 'x' } as never, runner(calls))
    expect(await m.stop('Ada')).toEqual({ action: 'stopped' })
    expect(await m.start('Ada')).toEqual({ action: 'started' })
    expect(await m.stop('nobody')).toEqual({ action: 'unknown agent' })
    expect(calls).toEqual(['stop Ada', 'start Ada'])
  })
})

describe('where /wstack is registered', () => {
  const serverOf = async (channel: string) => ({ ops: 's1', news: 's2', dm: null })[channel] ?? null

  test('the servers named and the servers of the ops and announcements channels, once each', async () => {
    expect(await commandServers(['s1'], ['ops', 'news'], serverOf)).toEqual(['s1', 's2'])
  })

  test('an office that names no servers still gets it where its ops channel is', async () => {
    expect(await commandServers([], ['ops', undefined], serverOf)).toEqual(['s1'])
  })

  test("a channel that can't be fetched is skipped and logged", async () => {
    const logged: string[] = []
    const failing = async (channel: string) => {
      if (channel === 'gone') throw new Error('Unknown Channel')
      return serverOf(channel)
    }
    expect(await commandServers([], ['gone', 'dm', 'news'], failing, l => logged.push(l))).toEqual(['s2'])
    expect(logged).toEqual(['could not find the server of channel gone: Error: Unknown Channel'])
  })
})

test("a program's post is one message; one too long is cut short, with the whole of it in a file", () => {
  expect(programMessage('short')).toEqual({ content: 'short' })
  const long = 'x'.repeat(5000)
  const m = programMessage(long)
  expect(m.content.length).toBe(2000)
  expect(m.content).toEndWith('the whole message is in the attached file, message.md)')
  expect(m.files).toHaveLength(1)
  expect(m.files![0]!.attachment.toString()).toBe(long)
})
