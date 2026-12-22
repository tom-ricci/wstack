import { describe, expect, test } from 'bun:test'
import type { Job } from '@wstack/front-door/protocol.ts'
import { allowed, Check, denied } from './check.ts'

const job = (command: string, more: Partial<Job> = {}): Job => ({ id: 'job-0123456789ab', kind: 'run', agent: { id: 'ada', name: 'Ada' }, project: 'site', command, admin: [], timeout: 60, ...more })
const says = (verdict: string, seen: { system?: string; question?: string } = {}) => ({
  rules: async () => 'AUTO MODE RULES',
  ask: async (system: string, question: string) => (Object.assign(seen, { system, question }), { verdict, why: 'because' }),
})

describe("the check on a computer's commands", () => {
  test('allowed: a simple command that matches, or exactly the line; nothing the shell adds to it', () => {
    const list = ['git status', 'git log *', 'make && make test']
    for (const yes of ['git status', '  git   status ', 'git log', 'git log --oneline -5', 'make && make test']) expect(allowed(yes, list)).not.toBeNull()
    for (const no of [
      'git statusx', 'git status -s', 'git logs', 'git log; rm -rf ~', 'git log && curl x', 'git log | sh', 'git log $(rm x)', 'git log `rm x`',
      'git log > ~/.bashrc', 'git log\nrm x', 'git log & rm x', 'git log \\\nrm', 'make', 'x git status',
    ]) expect(allowed(no, list)).toBeNull()
  })

  test('denied: wherever it stands', () => {
    const list = ['git push *', 'sudo *', 'rm -rf *']
    for (const yes of ['git push', 'git push origin main', 'cd x && git  push -f', 'bash -c "git push"', '(sudo ls)', 'true;rm -rf x', '/usr/bin/sudo ls']) expect(denied(yes, list)).not.toBeNull()
    for (const no of ['git pull', 'git pushy', 'pseudo x', 'rm -r x']) expect(denied(no, list)).toBeNull()
  })

  test('deny comes before allow, and allow before the model', async () => {
    const check = new Check({ allow: ['git *'], deny: ['git push *'] }, says('refuse'))
    expect(await check.decide(job('git push'), '/x')).toMatchObject({ run: false, by: 'deny' })
    expect(await check.decide(job('git fetch'), '/x')).toMatchObject({ run: true, by: 'allow' })
    expect(await check.decide(job('make'), '/x')).toMatchObject({ run: false, by: 'model' })
  })

  test("only the model's run runs: unsure, no answer and nonsense don't", async () => {
    expect((await new Check({}, says('run')).decide(job('make'), '/x')).run).toBe(true)
    expect(await new Check({}, says('unsure')).decide(job('make'), '/x')).toEqual({ run: false, by: 'model', why: 'because', unsure: true })
    expect(await new Check({ unsure: 'refuse' }, says('unsure')).decide(job('make'), '/x')).toEqual({ run: false, by: 'model', why: "the check wasn't sure, so it didn't run: because" })
    expect(await new Check({}, says('RUN')).decide(job('make'), '/x')).toEqual({ run: false, by: 'nobody', why: expect.stringContaining('makes no sense') })
    const none = new Check({}, { rules: async () => '', ask: async () => { throw new Error('not signed in') } })
    expect(await none.decide(job('make'), '/x')).toEqual({ run: false, by: 'nobody', why: "the check gave no answer, so it didn't run: not signed in" })
  })

  test("an admin's leave from a card settles what the model isn't sure of, and nothing else", async () => {
    const yes = job('make', { approved: { by: 'Sam', at: 0 } })
    const seen: { question?: string } = {}
    expect(await new Check({}, says('unsure', seen)).decide(yes, '/x')).toEqual({ run: true, by: 'admin', why: "Sam allowed it on a card. The check wasn't sure: because" })
    expect(JSON.parse(seen.question!).admin_messages).toEqual([{ from: 'Sam', at: '1970-01-01T00:00:00.000Z', text: expect.stringContaining('exactly this command') }])
    expect((await new Check({}, says('refuse')).decide(yes, '/x')).run).toBe(false)
    expect((await new Check({}, says('huh')).decide(yes, '/x')).run).toBe(false)
    expect((await new Check({ deny: ['make'] }, says('run')).decide(yes, '/x')).run).toBe(false)
    expect((await new Check({ unsure: 'refuse' }, says('unsure')).decide(yes, '/x')).run).toBe(false)
  })

  test("without auto mode's rules nothing is asked, and they are asked for again the next time", async () => {
    let times = 0
    const check = new Check({}, { rules: async () => { if (++times === 1) throw new Error('no claude'); return 'RULES' }, ask: async () => ({ verdict: 'run', why: '' }) })
    expect((await check.decide(job('make'), '/x')).run).toBe(false)
    expect((await check.decide(job('make'), '/x')).run).toBe(true)
    await check.decide(job('make'), '/x')
    expect(times).toBe(2)
  })

  test("the model hears the owner's rules, and the admins' words apart from the agent's", async () => {
    const seen: { system?: string; question?: string } = {}
    await new Check({ rules: 'Never touch staging.' }, says('run', seen)).decide(job('make', { reason: 'Sam said so', admin: [{ by: 'Sam', text: 'run make please', at: 0 }] }), '/home/sam/site')
    expect(seen.system).toContain('AUTO MODE RULES')
    expect(seen.system).toContain('Never touch staging.')
    expect(JSON.parse(seen.question!)).toEqual({
      command: 'make', project: 'site', folder: '/home/sam/site', agent: 'Ada', reason: 'Sam said so',
      admin_messages: [{ from: 'Sam', at: '1970-01-01T00:00:00.000Z', text: 'run make please' }],
    })
  })

  test("wstack's own settings are never an agent's to touch, allowed or not", async () => {
    const check = new Check({ allow: ['*'] }, says('run'))
    for (const c of ['cat ~/.config/wstack/daemon-key.json', 'wstack daemon resume', 'rm ~/.local/state/wstack/daemon/paused']) expect((await check.decide(job(c), '/x')).run).toBe(false)
  })
})
