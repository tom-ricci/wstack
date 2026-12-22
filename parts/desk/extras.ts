/**
 * What the chart gives an agent besides the office's own tools: skills and MCP servers (`skills` and
 * `mcpServers` in the values), read from the file WSTACK_EXTRAS names.
 *
 * Skills are folders of a git repository, pinned to a commit. The entrypoint runs this file with the
 * folder the harness reads skills from, before the session starts:
 *
 *   bun extras.ts ~/.claude/skills
 *
 * Each skill is fetched once, kept in ~/.cache/wstack/skills, and put in place afresh on every start,
 * so an edited copy goes back to what the chart says. One the chart no longer lists is removed. A
 * skill the agent installed itself stays, unless the chart names it too: then the agent's own is
 * moved to ~/.local/state/wstack/skills-replaced. What can't be fetched is said, and stops nothing.
 *
 * MCP servers go to the session with its start (claude.ts, codex.ts).
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { basename, join } from 'path'

/** A skill: the folder `path` (the repository's root without one) of `repo` at `commit`. */
export type Skill = { repo: string; commit: string; path?: string }

/** An MCP server: one at a url (http unless it says sse), or a command the agent runs. */
export type ExtraServer = { url: string; type?: 'http' | 'sse'; headers?: Record<string, string> } | { command: string; args?: string[]; env?: Record<string, string> }

export type Extras = { skills: Record<string, Skill>; mcpServers: Record<string, ExtraServer> }

const NONE: Extras = { skills: {}, mcpServers: {} }

export function loadExtras(file = process.env.WSTACK_EXTRAS): Extras {
  return file ? { ...NONE, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<Extras>) } : NONE
}

/**
 * The servers with the agent's secrets filled in: `${secret:<file>}` in a header, an argument or an
 * environment variable is what /run/wstack/secrets/<file> holds. A server whose secret isn't there
 * is left out, and said so.
 */
export function withSecrets(servers: Record<string, ExtraServer>, log: (line: string) => void, dir = join(process.env.WSTACK_RUN_DIR ?? '/run/wstack', 'secrets')): Record<string, ExtraServer> {
  const fill = (text: string) => text.replace(/\$\{secret:([A-Za-z0-9][-._A-Za-z0-9]*)\}/g, (_, file: string) => readFileSync(join(dir, file), 'utf8').trim())
  const each = (o: Record<string, string> | undefined) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fill(v)])) : undefined)
  const out: Record<string, ExtraServer> = {}
  for (const [name, s] of Object.entries(servers)) {
    try {
      out[name] = 'url' in s ? { ...s, ...(s.headers ? { headers: each(s.headers) } : {}) } : { ...s, ...(s.args ? { args: s.args.map(fill) } : {}), ...(s.env ? { env: each(s.env) } : {}) }
    } catch (e) {
      log(`the MCP server ${name} is left out: ${(e as { code?: string }).code === 'ENOENT' ? `there is no secret ${basename((e as { path?: string }).path ?? '')} (the agent's secrets in the chart)` : e}`)
    }
  }
  return out
}

/** Runs git with no questions asked, and gives up after a minute. */
async function git(cwd: string, ...args: string[]): Promise<void> {
  const p = Bun.spawn(['git', ...args], { cwd, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  const [code, said] = await Promise.all([p.exited, new Response(p.stderr).text()])
  if (code !== 0) throw new Error(said.trim().split('\n').at(-1) || `git ${args[0]} ended with ${code}`)
}

/** The skill's folder in the cache, fetched if it isn't there. git checks it against the commit. */
async function fetched(skill: Skill, cache: string): Promise<string> {
  const path = skill.path ?? ''
  const kept = join(cache, `${skill.repo}/${skill.commit}/${path}`.replace(/[^A-Za-z0-9.-]+/g, '_'))
  if (existsSync(kept)) return kept
  mkdirSync(cache, { recursive: true })
  const work = mkdtempSync(join(cache, '.fetching-'))
  try {
    const url = skill.repo.includes('://') ? skill.repo : `https://github.com/${skill.repo}`
    await git(work, 'init', '-q')
    await git(work, 'fetch', '-q', '--depth', '1', '--filter=blob:none', url, skill.commit)
    // the files this needs come now, so from the same place
    await git(work, 'config', 'remote.origin.url', url)
    await git(work, 'config', 'remote.origin.promisor', 'true')
    await git(work, 'checkout', '-q', 'FETCH_HEAD', '--', path || '.')
    rmSync(join(work, '.git'), { recursive: true, force: true })
    if (!existsSync(join(work, path, 'SKILL.md'))) throw new Error(`there is no SKILL.md in ${path || 'its root'}`)
    renameSync(join(work, path), kept)
    return kept
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Puts the chart's skills in the folder the harness reads, and takes out the ones it dropped. */
export async function placeSkills(skills: Record<string, Skill>, into: string, home: string, log: (line: string) => void): Promise<void> {
  const state = join(home, '.local', 'state', 'wstack')
  const listFile = join(state, 'skills.json')
  // the ones an earlier start put there
  const before = new Set<string>(existsSync(listFile) ? (JSON.parse(readFileSync(listFile, 'utf8')) as string[]) : [])
  const placed = new Set(before)
  for (const name of before) {
    if (name in skills) continue
    rmSync(join(into, name), { recursive: true, force: true })
    placed.delete(name)
    log(`skills: ${name} is no longer in the chart, and is gone`)
  }
  await Promise.all(
    Object.entries(skills).map(async ([name, skill]) => {
      try {
        const from = await fetched(skill, join(home, '.cache', 'wstack', 'skills'))
        const to = join(into, name)
        if (existsSync(to) && !before.has(name)) {
          const aside = join(state, 'skills-replaced', `${name}-${new Date().toISOString().replace(/\W/g, '')}`)
          mkdirSync(join(state, 'skills-replaced'), { recursive: true })
          cpSync(to, aside, { recursive: true })
          log(`skills: the chart has ${name} too, so the agent's own is now in ${aside}`)
        }
        rmSync(to, { recursive: true, force: true })
        cpSync(from, to, { recursive: true })
        placed.add(name)
      } catch (e) {
        log(`skills: ${name} could not be put in place (${e instanceof Error ? e.message : e})${before.has(name) ? '; the one from before stays' : ''}`)
      }
    }),
  )
  mkdirSync(state, { recursive: true })
  writeFileSync(listFile, `${JSON.stringify([...placed].sort())}\n`)
  const there = Object.keys(skills).filter(name => placed.has(name) && readdirSync(into).includes(name))
  if (there.length) log(`skills: ${there.sort().join(', ')}, from the chart`)
}

if (import.meta.main) await placeSkills(loadExtras().skills, process.argv[2]!, process.env.HOME!, line => console.log(line))
