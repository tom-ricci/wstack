import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main as on } from '@wstack/cli/on.ts'
import { createApp } from '@wstack/front-door/frontdoor.ts'
import { Keys } from '@wstack/front-door/keys.ts'
import type { AdminWords } from '@wstack/front-door/protocol.ts'
import { Computers } from '@wstack/post-office/computers.ts'
import { Check, type CheckSettings } from './check.ts'
import { Daemon } from './daemon.ts'
import { folderOf } from './run.ts'
import { problems, type Entry } from './settings.ts'

// the whole way, in one process: an agent's `wstack on`, the post office's part, a real front door,
// and the daemon, which really runs the commands. Only the model is a stand-in

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c()
})
const until = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(10)
  }
}

async function office(o: { check?: CheckSettings; agents?: string[]; verdict?: (command: string) => string | Promise<string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-'))
  mkdirSync(join(dir, 'site', 'docs'), { recursive: true })
  let clock = 0
  const computers = new Computers({ db: join(dir, 'computers.sqlite'), now: () => Date.now() + clock })
  const keys = new Keys(join(dir, 'keys.sqlite'))
  let down = false
  const app = createApp(
    { db: '', publicUrl: 'http://x' },
    {
      keys,
      log: () => {},
      postOffice: {
        url: 'http://po',
        token: 't',
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          // what the daemon says about its jobs doesn't get through
          if (down && String(input).includes('/jobs/')) throw new Error('down')
          return (await computers.fetch(new Request(input, init), 'front-door')) ?? new Response('{}', { status: 404 })
        }) as typeof fetch,
      },
    },
  )
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, fetch: app.fetch })
  cleanup.push(() => server.stop(true))
  const url = `http://127.0.0.1:${server.port}`
  let paused = false
  const log: Entry[] = []
  const asked: string[] = []
  const start = () => {
    const daemon = new Daemon({
      key: { url, key },
      settings: { projects: { site: join(dir, 'site') }, agents: o.agents ?? ['ada'] },
      check: new Check(o.check ?? {}, { rules: async () => '', ask: async (_s, q) => (asked.push(q), { verdict: (await o.verdict?.(JSON.parse(q).command)) ?? 'run', why: 'said the model' }) }),
      paused: () => paused,
      record: e => void log.push(e),
      beatMs: 20,
    })
    const done = daemon.work()
    cleanup.push(() => daemon.stop())
    return { daemon, done }
  }
  const key = keys.add('maple', 'computer')
  const first = start()
  await until(() => computers.any())

  let admin: AdminWords[] = []
  const as = (id: string, name: string) => async (...argv: string[]) => {
    const shown = { out: '', notes: '' }
    const code = await on(argv, { send: async call => JSON.parse(JSON.stringify(await computers.agent({ id, name }, () => admin, call))), out: t => (shown.out += t), note: l => (shown.notes += l + '\n') })
    return { code, ...shown }
  }
  return {
    dir, computers, log, asked, ada: as('ada', 'Ada'), bo: as('bo', 'Bo'), start, ...first,
    pause: (p: boolean) => (paused = p), later: (ms: number) => (clock += ms), cut: (d: boolean) => (down = d), adminSays: (text: string) => (admin = [{ by: 'Sam', text, at: 1 }]),
  }
}
const run = (command: string, ...flags: string[]) => ['maple', 'run', '-C', 'site', ...flags, '--', command]
const jobOf = (notes: string) => /job-[0-9a-f]{12}/.exec(notes)![0]

describe('a command on a computer', () => {
  test('runs in its project, and its output and exit code are the agent\'s', async () => {
    const { ada, dir, log, asked, adminSays } = await office()
    expect((await ada()).out).toBe('maple  on  site\n')
    adminSays('look at the site please')
    const r = await ada(...run('pwd; echo "café ☕" >&2; exit 3', '--reason', 'looking'))
    expect(r.code).toBe(3)
    expect(r.out.split('\n').sort()).toEqual(['', 'café ☕', join(dir, 'site')].sort())
    expect(JSON.parse(asked[0]!)).toMatchObject({ agent: 'Ada', reason: 'looking', admin_messages: [{ from: 'Sam', text: 'look at the site please' }] })
    // several words are a command and its arguments, as they are
    expect(await ada('maple', 'run', '-C', 'site/docs', '--', 'printf', '%s|', 'a b', "it's", '$HOME')).toMatchObject({ code: 0, out: "a b|it's|$HOME|" })
    expect(log.map(e => e.event)).toEqual(['asked', 'runs', 'ended', 'asked', 'runs', 'ended'])
    expect(log[2]).toMatchObject({ agent: 'ada', exit: 3, output: r.out.length })
  })

  test('output comes while it runs, and a wait cut off picks up again', async () => {
    const { ada, computers, dir } = await office()
    const { out: id } = await ada('maple', 'run', '-C', 'site', '--detach', '--', 'echo one; until [ -e go ]; do sleep 0.02; done; echo two')
    const job = id.trim()
    const seen = () => computers.agent({ id: 'ada', name: 'Ada' }, () => [], { op: 'wait', id: job }) as Promise<{ output: string; status: string }>
    const end = Date.now() + 8000
    while ((await seen()).output !== 'one\n' && Date.now() < end) await Bun.sleep(10)
    expect(await seen()).toMatchObject({ output: 'one\n', status: 'running' })
    writeFileSync(join(dir, 'site', 'go'), '')
    expect(await ada('maple', 'wait', job)).toMatchObject({ code: 0, out: 'one\ntwo\n' })
  })

  test('a refusal says why, and nothing ran', async () => {
    const { ada, bo, dir, log } = await office({ check: { deny: ['touch bad'] }, verdict: c => (c.includes('odd') ? 'unsure' : 'refuse') })
    expect(await ada(...run('touch bad'))).toMatchObject({ code: 126, out: '', notes: expect.stringContaining('maple refused: this computer never runs "touch bad"') })
    expect((await ada(...run('touch worse'))).notes).toContain('said the model')
    expect((await ada(...run('touch odd'))).notes).toContain("wasn't sure")
    expect((await bo(...run('touch bo'))).notes).toContain("its owner hasn't let Bo (bo) work here")
    for (const f of ['bad', 'worse', 'odd', 'bo']) expect(existsSync(join(dir, 'site', f))).toBe(false)
    expect(log.filter(e => e.event === 'runs')).toEqual([])
  })

  test("a job is its agent's: another can't read or stop it", async () => {
    const { ada, bo } = await office()
    const id = jobOf((await ada(...run('echo mine'))).notes)
    expect(await bo('maple', 'wait', id)).toMatchObject({ code: 125, out: '' })
    expect((await bo('maple', 'stop', id)).notes).toContain('no job')
  })

  test('stopped by its agent, by its time, or by the owner pausing: all of it ends', async () => {
    const { ada, dir, pause, computers } = await office()
    // the shell's child too, not the shell alone
    const beat = (f: string) => `(while true; do date +%s%N > ${f}; sleep 0.02; done) & wait`
    const still = async (f: string) => {
      const at = async () => (existsSync(join(dir, 'site', f)) ? await Bun.file(join(dir, 'site', f)).text() : '')
      const a = await at()
      await Bun.sleep(150)
      return a === (await at()) && a !== ''
    }
    const begun = (f: string) => until(() => existsSync(join(dir, 'site', f)))

    const one = ada(...run(beat('one')))
    await begun('one')
    const id = (computers.db.query("SELECT id FROM jobs WHERE status = 'running'").get() as { id: string }).id
    expect((await ada('maple', 'stop', id)).out).toContain('is told to end it')
    expect(await one).toMatchObject({ code: 124, notes: expect.stringContaining('the agent stopped it') })
    expect(await still('one')).toBe(true)

    expect(await ada(...run(beat('two'), '--timeout', '1'))).toMatchObject({ code: 124, notes: expect.stringContaining('longer than 1 s') })
    expect(await still('two')).toBe(true)

    const three = ada(...run(beat('three')))
    await begun('three')
    pause(true)
    expect(await three).toMatchObject({ code: 124, notes: expect.stringContaining('the owner paused') })
    expect(await still('three')).toBe(true)
    await until(() => computers.list()[0]!.paused)
    expect((await ada(...run('ls'))).notes).toContain('maple is paused')
    pause(false)
    await until(() => !computers.list()[0]!.paused)
    expect((await ada(...run('echo back'))).out).toBe('back\n')
  })

  test('paused while the check thinks: it does not run after all', async () => {
    let answer = (_: string) => {}
    const { ada, dir, pause, asked } = await office({ verdict: () => new Promise(r => (answer = r)) })
    const r = ada(...run('touch late'))
    await until(() => asked.length === 1)
    pause(true)
    await Bun.sleep(80)
    answer('run')
    expect((await r).code).toBe(124)
    expect(existsSync(join(dir, 'site', 'late'))).toBe(false)
  })

  test('what a command leaves in the background ends with it, and does not hold it up', async () => {
    const { ada } = await office()
    const t = Date.now()
    expect(await ada(...run('sleep 30 & echo started'))).toMatchObject({ code: 0, out: 'started\n' })
    expect(Date.now() - t).toBeLessThan(4000)
  })

  test('the office out of reach for a moment: the output still arrives, once', async () => {
    const { ada, cut } = await office()
    const r = ada(...run('for i in 1 2 3 4 5 6 7 8; do echo $i; sleep 0.1; done'))
    await Bun.sleep(250)
    cut(true)
    await Bun.sleep(300)
    cut(false)
    expect(await r).toMatchObject({ code: 0, out: '1\n2\n3\n4\n5\n6\n7\n8\n' })
  })

  test('a lot of output, all of it escapes: it arrives whole, up to the most that is kept', async () => {
    const { ada } = await office()
    const some = await ada(...run("head -c 700000 /dev/zero | tr '\\0' '\\033'"))
    expect(some.code).toBe(0)
    expect(some.out).toBe('\x1b'.repeat(700_000))
    const much = await ada(...run("head -c 1500000 /dev/zero | tr '\\0' x; exit 4"))
    expect(much.code).toBe(4)
    expect(much.out).toBe('x'.repeat(1_000_000) + '\n[over 1000000 characters: the rest is left out]\n')
  })

  test('given up by the office before the daemon could say it has it: it does not run', async () => {
    const { ada, cut, computers, dir, log } = await office()
    cut(true)
    const id = (await ada('maple', 'run', '-C', 'site', '--detach', '--', 'touch given-up')).out.trim()
    await until(() => log.length === 1)
    computers.db.query("UPDATE jobs SET status = 'failed', ended = 1 WHERE id = ?").run(id)
    cut(false)
    await until(() => log.length === 2)
    expect(log[1]).toMatchObject({ event: 'ended', why: expect.stringContaining('given it up') })
    expect(existsSync(join(dir, 'site', 'given-up'))).toBe(false)
  })

  test('a computer that is away: asked nothing, and nothing asked before runs when it is back', async () => {
    const { ada, daemon, later, start, dir, computers } = await office()
    await daemon.stop()
    // it left just now, so the office still takes it for being there
    const { out: id } = await ada('maple', 'run', '-C', 'site', '--detach', '--', 'touch late')
    later(3_600_000)
    expect((await ada()).out).toContain('maple  off since')
    expect((await ada(...run('ls'))).notes).toContain('maple is offline')
    start()
    await until(() => computers.list()[0]!.online)
    expect(await ada('maple', 'wait', id.trim())).toMatchObject({ code: 125, notes: expect.stringContaining('went offline before it took this') })
    expect(existsSync(join(dir, 'site', 'late'))).toBe(false)
  })

  test('a daemon that starts again says what ran before is lost', async () => {
    const { ada, computers } = await office()
    computers.db.query("INSERT INTO jobs (id, computer, agent, job, status, created) VALUES ('job-aaaaaaaaaaaa', 'maple', 'ada', ?, 'running', 0)").run(JSON.stringify({ project: 'site', command: 'x' }))
    await computers.fetch(new Request('http://po/computers/hello?computer=maple', { method: 'POST', body: JSON.stringify({ version: '', projects: ['site'], started: true }) }), 'front-door')
    expect(await ada('maple', 'wait', 'job-aaaaaaaaaaaa')).toMatchObject({ code: 125, notes: expect.stringContaining('started again meanwhile') })
  })

  test('only the front door speaks for a computer', async () => {
    const { computers } = await office()
    expect((await computers.fetch(new Request('http://po/computers/work?computer=maple'), 'idle-nudge'))!.status).toBe(401)
    expect((await computers.fetch(new Request('http://po/computers/work?computer=maple'), null))!.status).toBe(401)
    expect(await computers.fetch(new Request('http://po/lines'), 'front-door')).toBeNull()
  })

  test('an update sent twice is kept once', async () => {
    const { computers, ada, daemon } = await office()
    await daemon.stop()
    const id = (await ada('maple', 'run', '-C', 'site', '--detach', '--', 'x')).out.trim()
    const say = (body: object) => computers.fetch(new Request(`http://po/computers/jobs/${id}?computer=maple`, { method: 'POST', body: JSON.stringify(body) }), 'front-door')
    await say({ status: 'running', output: 'abc', at: 0 })
    await say({ status: 'running', output: 'abcde', at: 0 })
    await say({ status: 'done', output: 'f', at: 5, exit: 0 })
    expect(await ada('maple', 'wait', id)).toMatchObject({ code: 0, out: 'abcdef' })
  })

  test('how it is asked: mistakes are said', async () => {
    const { ada } = await office()
    expect((await ada('maple', 'run', '--', 'ls')).code).toBe(2)
    expect((await ada('maple', 'run', '-C', 'site')).code).toBe(2)
    expect((await ada('maple', 'run', '-C', 'site', 'ls')).code).toBe(2)
    expect((await ada('nope', 'run', '-C', 'site', '--', 'ls')).notes).toContain('there are maple')
    expect((await ada('maple', 'run', '-C', 'other', '--', 'ls')).notes).toContain('there are site')
    expect((await ada('maple', 'run', '-C', 'site/nope', '--', 'ls')).notes).toContain('no folder nope in site')
  })
})

test('a folder outside its project is refused, through a link too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'folder-'))
  mkdirSync(join(dir, 'site', 'in'), { recursive: true })
  mkdirSync(join(dir, 'site-old'))
  symlinkSync(dir, join(dir, 'site', 'out'))
  const projects = { site: join(dir, 'site') }
  expect(folderOf('site/in', projects)).toEndWith('/site/in')
  for (const p of ['site/..', 'site/out', 'site/../site-old', 'site/out/site-old', 'other', 'toString']) expect(() => folderOf(p, projects)).toThrow()
})

test('settings: a misspelt one is an error, not a rule that is quietly missing', () => {
  expect(problems({ projects: { a: '~/a' }, agents: ['ada'], check: { deny: ['x'] } })).toEqual([])
  expect(problems({ check: { denied: ['x'] } } as object)).toEqual(['no setting "check.denied"'])
  expect(problems({ agents: 'ada' } as object)).toHaveLength(1)
  expect(problems({ projects: { a: 'relative/path' } })).toHaveLength(1)
})
