import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// the agent's entrypoint, run on a home in a temporary folder. `bun` (the desk) and `gh` are
// stand-ins that write down what they were given; git, node and ssh-keygen are the real ones
const script = join(import.meta.dir, 'agent-entrypoint.sh')
const needs = ['git', 'node', 'ssh-keygen', 'sh'].every(t => Bun.which(t) !== null)

function office() {
  const root = mkdtempSync(join(tmpdir(), 'entrypoint-'))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const run = join(root, 'run')
  const etc = join(root, 'etc')
  for (const d of [home, bin, join(run, 'github'), join(etc, 'skills', 'find-skills')]) mkdirSync(d, { recursive: true })
  // the desk (host.ts) is a stand-in; the entrypoint's helpers run on the real bun
  writeFileSync(
    join(bin, 'bun'),
    `#!/bin/sh\ncase "$1" in */host.ts) ;; *) exec ${process.execPath} "$@" ;; esac\n{ pwd; echo "token=\${CLAUDE_CODE_OAUTH_TOKEN:-}"; echo "state=$WSTACK_STATE_DIR"; } > "$HOME/desk-ran"\n`,
  )
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "gh $*" >> "$HOME/gh-ran"\n`)
  for (const f of ['bun', 'gh']) chmodSync(join(bin, f), 0o755)
  writeFileSync(join(etc, 'skills', 'find-skills', 'SKILL.md'), 'find skills\n')
  const start = (env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(['sh', script], {
      cwd: root,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        WSTACK_RUN_DIR: run,
        WSTACK_ETC_DIR: etc,
        WSTACK_AGENT_ID: 'ada',
        WSTACK_DISPLAY_NAME: 'Ada Lovelace',
        CLAUDE_CODE_OAUTH_TOKEN: 'office-token',
        ...env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return r.stdout.toString()
  }
  const gitConfig = (key: string) => Bun.spawnSync(['git', 'config', '--global', key], { env: { HOME: home, PATH: process.env.PATH } }).stdout.toString().trim()
  const ran = () => readFileSync(join(home, 'desk-ran'), 'utf8')
  return { root, home, run, etc, start, gitConfig, ran }
}

describe.skipIf(!needs)("the agent's entrypoint", () => {
  test('works in ~/desk, trusted, and hands over to the desk', () => {
    const { home, start, ran } = office()
    start()
    expect(ran()).toContain(`${home}/desk\n`)
    expect(ran()).toContain(`state=${home}/.local/state/wstack`)
    const claude = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))
    expect(claude.hasCompletedOnboarding).toBe(true)
    expect(claude.projects[`${home}/desk`].hasTrustDialogAccepted).toBe(true)
  })

  test('git as the agent, its commits and tags signed with a key made once', () => {
    const { home, start, gitConfig } = office()
    const out = start({ WSTACK_GIT_EMAIL: 'bot@example.com' })
    expect(gitConfig('user.name')).toBe('Ada Lovelace')
    expect(gitConfig('user.email')).toBe('bot@example.com')
    expect(gitConfig('commit.gpgsign')).toBe('true')
    expect(gitConfig('tag.gpgsign')).toBe('true')
    expect(gitConfig('gpg.format')).toBe('ssh')
    const pub = readFileSync(join(home, '.ssh', 'signing_ed25519.pub'), 'utf8')
    expect(out).toContain(`signing key of Ada Lovelace: ${pub.trim()}`)
    expect(readFileSync(join(home, '.ssh', 'allowed_signers'), 'utf8')).toBe(`bot@example.com ${pub}`)
    start()
    expect(readFileSync(join(home, '.ssh', 'signing_ed25519.pub'), 'utf8')).toBe(pub)
    // with no office email, a placeholder that is clearly not an address
    expect(gitConfig('user.email')).toBe('ada@wstack.invalid')
  })

  test("gh with the agent's own token, for git over https too", () => {
    const { home, run, start, gitConfig } = office()
    start()
    expect(existsSync(join(home, '.config', 'gh', 'hosts.yml'))).toBe(false)
    writeFileSync(join(run, 'github', 'token'), 'ghp_example')
    start({ WSTACK_GITHUB_LOGIN: 'office-bot' })
    const hosts = readFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'utf8')
    expect(hosts).toContain('        office-bot:\n            oauth_token: ghp_example')
    expect(hosts).toContain('    user: office-bot')
    expect(gitConfig('credential.https://github.com.helper')).toBe('!gh auth git-credential')
    // another account the agent was signed in to stays, and a new token replaces the old one
    writeFileSync(
      join(home, '.config', 'gh', 'hosts.yml'),
      'github.com:\n    users:\n        office-bot:\n            oauth_token: ghp_old\n        a-person:\n            oauth_token: gho_person\n    git_protocol: ssh\n    user: a-person\n    oauth_token: gho_person\n',
    )
    writeFileSync(join(run, 'github', 'token'), 'ghp_new\n')
    start({ WSTACK_GITHUB_LOGIN: 'office-bot' })
    const both = Bun.YAML.parse(readFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'utf8')) as any
    expect(both['github.com']).toEqual({
      users: { 'office-bot': { oauth_token: 'ghp_new' }, 'a-person': { oauth_token: 'gho_person' } },
      git_protocol: 'ssh',
      user: 'office-bot',
      oauth_token: 'ghp_new',
    })
    // without the login, gh is asked to sign in with the token
    start()
    expect(readFileSync(join(home, 'gh-ran'), 'utf8')).toContain('gh auth login --with-token')
  })

  test('find-skills put in place, and the agent-start.d scripts run', async () => {
    const { home, start } = office()
    mkdirSync(join(home, '.config', 'agent-start.d'), { recursive: true })
    writeFileSync(join(home, '.config', 'agent-start.d', 'watch'), '#!/bin/sh\necho watching\n')
    chmodSync(join(home, '.config', 'agent-start.d', 'watch'), 0o755)
    writeFileSync(join(home, '.config', 'agent-start.d', 'not-executable'), '#!/bin/sh\necho no\n')
    start()
    expect(readFileSync(join(home, '.claude', 'skills', 'find-skills', 'SKILL.md'), 'utf8')).toBe('find skills\n')
    const log = join(home, '.local', 'state', 'agent-start.log')
    for (let i = 0; i < 50 && !(existsSync(log) && readFileSync(log, 'utf8').includes('watching')); i++) await Bun.sleep(20)
    expect(readFileSync(log, 'utf8')).toBe('watching\n')
  })

  test('a second start writes over find-skills, though the image keeps it read-only', () => {
    const { home, etc, start } = office()
    const pinned = join(etc, 'skills', 'find-skills', 'SKILL.md')
    chmodSync(pinned, 0o444)
    start()
    // an image with a newer copy
    chmodSync(pinned, 0o644)
    writeFileSync(pinned, 'find skills, newer\n')
    chmodSync(pinned, 0o444)
    start()
    expect(readFileSync(join(home, '.claude', 'skills', 'find-skills', 'SKILL.md'), 'utf8')).toBe('find skills, newer\n')
  })

  test("the chart's skills go where the harness looks, and are taken out once it has none", () => {
    const { root, home, start } = office()
    const repo = join(root, 'repo')
    mkdirSync(repo)
    writeFileSync(join(repo, 'SKILL.md'), 'grill\n')
    const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo }).stdout.toString().trim()
    git('init', '-q')
    git('add', '.')
    git('commit', '-q', '-m', 'x')
    const file = join(root, 'extras.json')
    writeFileSync(file, JSON.stringify({ skills: { grill: { repo: `file://${repo}`, commit: git('rev-parse', 'HEAD') } } }))
    expect(start({ WSTACK_EXTRAS: file })).toContain('skills: grill, from the chart')
    expect(readFileSync(join(home, '.claude', 'skills', 'grill', 'SKILL.md'), 'utf8')).toBe('grill\n')
    start()
    expect(existsSync(join(home, '.claude', 'skills', 'grill'))).toBe(false)
    expect(existsSync(join(home, '.claude', 'skills', 'find-skills'))).toBe(true)
    start({ WSTACK_EXTRAS: file, WSTACK_HARNESS: 'codex' })
    expect(existsSync(join(home, '.agents', 'skills', 'grill', 'SKILL.md'))).toBe(true)
  })

  test("the agent's own login when its home has one, the office token otherwise", () => {
    const { home, start, ran } = office()
    expect(start()).toContain('wstack login ada')
    expect(ran()).toContain('token=office-token')
    // Remote Control without its own login: the token, and word that it needs one
    expect(start({ WSTACK_REMOTE_CONTROL: 'Ada' })).toContain('no Remote Control until it has its own')
    expect(ran()).toContain('token=office-token')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{}}')
    // its own login wins, with Remote Control or without
    expect(start()).toContain('login: its own')
    expect(ran()).toContain('token=\n')
    start({ WSTACK_REMOTE_CONTROL: 'Ada' })
    expect(ran()).toContain('token=\n')
  })

  test('the state folder under its old name is moved once', () => {
    const { home, start } = office()
    mkdirSync(join(home, '.local', 'state', 'switchboard'), { recursive: true })
    writeFileSync(join(home, '.local', 'state', 'switchboard', 'record.sqlite'), 'kept')
    start()
    expect(readFileSync(join(home, '.local', 'state', 'wstack', 'record.sqlite'), 'utf8')).toBe('kept')
  })

  test('a Codex agent: AGENTS.md for the introduction and its own instructions, its skills where Codex looks', () => {
    const { root, home, start, ran } = office()
    writeFileSync(join(root, 'introduction.md'), 'You are Ada.\n')
    writeFileSync(join(root, 'own.md'), 'Work on the engine.\n')
    const out = start({ WSTACK_HARNESS: 'codex', WSTACK_INTRODUCTION: join(root, 'introduction.md'), AGENT_INSTRUCTIONS: join(root, 'own.md') })
    expect(out).toContain('harness: codex')
    expect(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8')).toBe('You are Ada.\n')
    expect(readFileSync(join(home, 'desk', 'AGENTS.md'), 'utf8')).toBe('Work on the engine.\n')
    expect(readFileSync(join(home, '.agents', 'skills', 'find-skills', 'SKILL.md'), 'utf8')).toBe('find skills\n')
    // nothing of Claude Code's
    expect(existsSync(join(home, '.claude.json'))).toBe(false)
    expect(existsSync(join(home, 'desk', 'CLAUDE.md'))).toBe(false)
    expect(existsSync(join(home, '.claude', 'skills'))).toBe(false)
    expect(ran()).toContain(`${home}/desk\n`)
  })
})

// the entrypoint with the desk under it. The desk is a script the test gives: each start adds a line to
// ~/starts, and $n is which start it is. Where bwrap can make one (some CI runners forbid that), the
// entrypoint is the first process of a pid namespace, as in a pod
const BWRAP = Bun.which('bwrap')
const ownPids = BWRAP !== null && Bun.spawnSync([BWRAP, '--dev-bind', '/', '/', '--unshare-pid', 'true']).exitCode === 0

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function container(host: string) {
  const { root, home, run, etc } = office()
  const bin = join(root, 'bin')
  writeFileSync(join(root, 'host.sh'), `echo start >> "$HOME/starts"; n=$(wc -l < "$HOME/starts")\n${host}\n`)
  writeFileSync(join(bin, 'bun'), `#!/bin/sh\ncase "$1" in */host.ts) exec sh ${root}/host.sh ;; *) exec ${process.execPath} "$@" ;; esac\n`)
  mkdirSync(join(home, '.config', 'agent-start.d'), { recursive: true })
  writeFileSync(join(home, '.config', 'agent-start.d', 'watch'), '#!/bin/sh\necho watching >> "$HOME/watching"\nexec sleep 60\n')
  chmodSync(join(home, '.config', 'agent-start.d', 'watch'), 0o755)
  const proc = Bun.spawn([...(ownPids ? [BWRAP!, '--dev-bind', '/', '/', '--unshare-pid', '--as-pid-1', '--die-with-parent', '--info-fd', '3'] : []), 'sh', script], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, GIT_CONFIG_NOSYSTEM: '1', WSTACK_RUN_DIR: run, WSTACK_ETC_DIR: etc, WSTACK_AGENT_ID: 'ada' },
    stdio: ['ignore', 'ignore', 'inherit', Bun.file(join(root, 'info.json'))],
    // a group of its own, to end whatever the container would have
    detached: true,
  })
  cleanups.push(() => {
    try {
      process.kill(-proc.pid, 'SIGKILL')
    } catch {}
  })
  const read = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : '')
  const until = async (name: string, text: string) => {
    for (let i = 0; i < 400 && !read(name).includes(text); i++) await Bun.sleep(25)
    expect(read(name)).toContain(text)
  }
  const first = () => (ownPids ? (JSON.parse(readFileSync(join(root, 'info.json'), 'utf8'))['child-pid'] as number) : proc.pid)
  /** Signals the container's first process, as Kubernetes does. */
  const signal = (name: NodeJS.Signals) => process.kill(first(), name)
  /** The states of what the first process has under it: Z has ended, and wasn't reaped. */
  const states = () =>
    readdirSync('/proc').filter(p => /^\d+$/.test(p)).flatMap(p => {
      try {
        const stat = readFileSync(`/proc/${p}/stat`, 'utf8')
        const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        return Number(parent) === first() ? [state!] : []
      } catch {
        return []
      }
    })
  return { proc, read, until, signal, states }
}

describe.skipIf(!needs)("the agent's entrypoint, with the desk under it", () => {
  test('a handoff (75) starts the desk again, and what runs in the container goes on', async () => {
    const { proc, read, until, signal, states } = container(`
      if [ "$n" = 1 ]; then
        echo "kept=\${WSTACK_KEPT_RUNNING:-}" > "$HOME/first"
        # a job of the agent's, left without a parent, and one that ends as soon as it is
        (sleep 60 & echo $! > "$HOME/job")
        (sleep 0.1 &)
        exit 75
      fi
      kill -0 "$(cat "$HOME/job")" && echo job >> "$HOME/second"
      sleep 0.5
      echo "kept=\${WSTACK_KEPT_RUNNING:-}" >> "$HOME/second"
      trap 'exit 0' TERM
      while :; do sleep 0.1; done`)
    await until('second', 'kept=')
    expect(read('first')).toBe('kept=\n')
    expect(read('second')).toBe('job\nkept=1\n')
    // the desk and the watcher, and as the first process the job too: all alive, and nothing unreaped
    expect(states()).toHaveLength(ownPids ? 3 : 2)
    expect(states()).not.toContain('Z')
    // the agent-start.d programs run on: not started a second time
    expect(read('watching')).toBe('watching\n')
    signal('SIGTERM')
    expect(await proc.exited).toBe(0)
    expect(read('starts')).toBe('start\nstart\n')
  }, 20_000)

  test('SIGTERM reaches the desk once, which takes its time to end, and nothing starts after it', async () => {
    const { proc, read, until, signal } = container(`
      trap 'echo term >> "$HOME/signals"; sleep 1; echo handoff >> "$HOME/signals"; exit 75' TERM
      echo ready > "$HOME/ready"
      while :; do sleep 0.1; done`)
    await until('ready', 'ready')
    signal('SIGTERM')
    await proc.exited
    expect(read('signals')).toBe('term\nhandoff\n')
    expect(read('starts')).toBe('start\n')
  }, 20_000)

  test('any other exit ends the container, with its code', async () => {
    for (const code of [0, 1]) {
      const { proc, read } = container(`exit ${code}`)
      expect(await proc.exited).toBe(code)
      expect(read('starts')).toBe('start\n')
    }
  }, 20_000)
})
