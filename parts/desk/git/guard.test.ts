import { beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// the agents' guarded git (git.sh and pre-push.sh), built the way the image builds it, against
// a real remote in a temporary folder. The real git: on an agent's machine the one on PATH is
// already this wrapper, but git's exec path holds the binary itself
const execPath = Bun.which('git') ? Bun.spawnSync(['git', '--exec-path']).stdout.toString().trim() : ''
const gitBin = execPath ? join(execPath, 'git') : null
const bash = Bun.which('bash')

let dir = ''
let git = ''
const env = () => ({
  // the hook's own git calls go through the wrapper too
  PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
  HOME: dir,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Ada',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Ada',
  GIT_COMMITTER_EMAIL: 'ada@example.com',
})

function run(args: string[], extra: Record<string, string> = {}, cwd = join(dir, 'work')) {
  const r = Bun.spawnSync([git, ...args], { cwd, env: { ...env(), ...extra }, stderr: 'pipe', stdout: 'pipe' })
  return { ok: r.exitCode === 0, err: r.stderr.toString() }
}

function commit(message: string) {
  writeFileSync(join(dir, 'work', 'file'), message)
  expect(run(['add', 'file']).ok).toBe(true)
  expect(run(['commit', '-q', '-m', message]).ok).toBe(true)
}

describe.skipIf(!gitBin || !bash)('the guarded git', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'git-guard-'))
    const hooks = join(dir, 'hooks')
    mkdirSync(hooks)
    copyFileSync(join(import.meta.dir, 'pre-push.sh'), join(hooks, 'pre-push'))
    chmodSync(join(hooks, 'pre-push'), 0o755)
    copyFileSync(join(import.meta.dir, 'prepare-commit-msg.sh'), join(hooks, 'prepare-commit-msg'))
    chmodSync(join(hooks, 'prepare-commit-msg'), 0o755)
    mkdirSync(join(dir, 'bin'))
    git = join(dir, 'bin', 'git')
    const script = readFileSync(join(import.meta.dir, 'git.sh'), 'utf8').replaceAll('@bash@', bash!).replaceAll('@git@', gitBin!).replaceAll('@hooks@', hooks)
    writeFileSync(git, script)
    chmodSync(git, 0o755)
    expect(run(['init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git')], {}, dir).ok).toBe(true)
    expect(run(['init', '-q', '-b', 'main', join(dir, 'work')], {}, dir).ok).toBe(true)
    expect(run(['remote', 'add', 'origin', join(dir, 'origin.git')]).ok).toBe(true)
    commit('one')
  })

  test('ordinary pushes go through, to the default branch too', () => {
    expect(run(['push', '-q', 'origin', 'main']).ok).toBe(true)
    commit('two')
    expect(run(['push', '-q', 'origin', 'main']).ok).toBe(true)
  })

  test('a push that rewrites or deletes the default branch is refused', () => {
    expect(run(['reset', '-q', '--hard', 'HEAD~1']).ok).toBe(true)
    commit('rewritten')
    const forced = run(['push', '-q', '--force', 'origin', 'main'])
    expect(forced.ok).toBe(false)
    expect(forced.err).toContain('push refused: it would rewrite main')
    const deleted = run(['push', '-q', 'origin', ':main'])
    expect(deleted.ok).toBe(false)
    expect(deleted.err).toContain('it would delete main')
    expect(run(['reset', '-q', '--hard', 'origin/main']).ok).toBe(true)
  })

  test('other branches can be force pushed and deleted', () => {
    expect(run(['checkout', '-q', '-b', 'feature']).ok).toBe(true)
    commit('three')
    expect(run(['push', '-q', 'origin', 'feature']).ok).toBe(true)
    expect(run(['commit', '-q', '--amend', '-m', 'three, again']).ok).toBe(true)
    expect(run(['push', '-q', '--force', 'origin', 'feature']).ok).toBe(true)
    expect(run(['push', '-q', 'origin', ':feature']).ok).toBe(true)
    expect(run(['checkout', '-q', 'main']).ok).toBe(true)
  })

  test("the remote's own default branch is guarded, whatever its name", () => {
    expect(run(['push', '-q', 'origin', 'main:develop']).ok).toBe(true)
    expect(run(['symbolic-ref', 'HEAD', 'refs/heads/develop'], {}, join(dir, 'origin.git')).ok).toBe(true)
    const deleted = run(['push', '-q', 'origin', ':develop'])
    expect(deleted.err).toContain('it would delete develop')
    expect(run(['symbolic-ref', 'HEAD', 'refs/heads/main'], {}, join(dir, 'origin.git')).ok).toBe(true)
    // develop is no longer the default branch: it can go
    expect(run(['push', '-q', 'origin', ':develop']).ok).toBe(true)
  })

  test('the guard cannot be skipped', () => {
    for (const args of [
      ['push', '--no-verify', 'origin', ':main'],
      ['push', '--no-veri', 'origin', ':main'],
      ['push', '-c', 'core.hooksPath=/dev/null'],
      ['log', '--grep', 'core.hooksPath=/dev/null'],
    ]) {
      const r = run(args)
      expect(r.ok).toBe(false)
      expect(r.err).toContain('is turned off here')
    }
    const fromEnv = run(['push', 'origin', ':main'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' })
    expect(fromEnv.err).toContain('is turned off here')
    const fromParameters = run(['push', 'origin', ':main'], { GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/dev/null'" })
    expect(fromParameters.err).toContain('is turned off here')
    // --no-verify on a commit skips only the repo's own commit hooks: allowed
    commit('four')
    expect(run(['commit', '-q', '--allow-empty', '--no-verify', '-m', 'five']).ok).toBe(true)
  })

  test('a core.hooksPath set before the command is dropped, and the guard still runs', () => {
    // a tool keeping hooks out of its own git calls, as GitHub Next's Projections does
    for (const args of [
      ['-c', 'core.hooksPath=/dev/null', 'log', '-1'],
      ['-c', 'core.hookspath=/dev/null', 'status'],
      ['-C', join(dir, 'work'), '-c', 'core.hooksPath', '--config-env=core.hooksPath=HOME', '--config-env', 'core.hooksPath=HOME', 'log', '-1'],
    ]) {
      expect(run(args)).toEqual({ ok: true, err: '' })
    }
    // other settings keep their place
    const abbrev = Bun.spawnSync([git, '-c', 'core.hooksPath=/dev/null', '-c', 'core.abbrev=12', 'log', '-1', '--format=%h'], { cwd: join(dir, 'work'), env: env() })
    expect(abbrev.stdout.toString().trim()).toHaveLength(12)
    for (const args of [
      ['-c', 'core.hooksPath=/dev/null', 'push', 'origin', ':main'],
      ['--config-env=core.hooksPath=HOME', 'push', 'origin', ':main'],
    ]) {
      const r = run(args)
      expect(r.ok).toBe(false)
      expect(r.err).toContain('it would delete main')
    }
  })

  test("the repo's own pre-push hook still runs after the guard", () => {
    const own = join(dir, 'work', '.git', 'hooks', 'pre-push')
    writeFileSync(own, '#!/bin/sh\necho "own hook ran" >&2\nexit 1\n')
    chmodSync(own, 0o755)
    const r = run(['push', '-q', 'origin', 'main'])
    expect(r.ok).toBe(false)
    expect(r.err).toContain('own hook ran')
  })

  test("a commit keeps the agent's message, without Claude Code's or Codex's attribution, even with --no-verify", () => {
    const message = [
      'Fix the router port',
      '',
      'It listens on 8766. Co-Authored-By: lines for people stay.',
      '',
      'Co-Authored-By: Sam <sam@example.com>',
      'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>',
      'Co-authored-by: Codex <noreply@openai.com>',
      'Claude-Session: https://claude.ai/code/session_0123',
      '',
      '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
      'Generated with [Codex](https://openai.com/codex/).',
      '',
    ].join('\n')
    for (const extra of [[], ['--no-verify']]) {
      writeFileSync(join(dir, 'work', 'file'), `${Math.random()}`)
      expect(run(['add', 'file']).ok).toBe(true)
      expect(run(['commit', '-q', ...extra, '-m', message]).ok).toBe(true)
      const got = Bun.spawnSync([git, 'log', '-1', '--format=%B'], { cwd: join(dir, 'work'), env: env() }).stdout.toString().trimEnd()
      expect(got).toBe('Fix the router port\n\nIt listens on 8766. Co-Authored-By: lines for people stay.\n\nCo-Authored-By: Sam <sam@example.com>')
    }
  })
})
