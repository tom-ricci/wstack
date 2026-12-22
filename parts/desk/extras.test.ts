import { beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { placeSkills, type Skill, withSecrets } from './extras.ts'

const temp = () => mkdtempSync(join(tmpdir(), 'extras-'))

describe.skipIf(!Bun.which('git'))("the chart's skills", () => {
  // a repository with two versions of a skill, and one more
  const repo = join(temp(), 'skills')
  const commits: string[] = []
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return r.stdout.toString().trim()
  }
  const put = (path: string, text: string) => {
    mkdirSync(join(repo, path, '..'), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  beforeAll(() => {
    mkdirSync(repo)
    git('init', '-q')
    for (const version of ['one', 'two']) {
      put('skills/grill/SKILL.md', `grill ${version}\n`)
      put('skills/grill/more/notes.md', `notes ${version}\n`)
      put('SKILL.md', 'the root\n')
      git('add', '.')
      git('commit', '-q', '-m', version)
      commits.push(git('rev-parse', 'HEAD'))
    }
  })
  const grill = (n: number): Skill => ({ repo: `file://${repo}`, commit: commits[n]!, path: 'skills/grill' })

  function home() {
    const at = temp()
    const into = join(at, '.claude', 'skills')
    mkdirSync(into, { recursive: true })
    const said: string[] = []
    return { at, into, said, read: (path: string) => readFileSync(join(into, path), 'utf8'), place: (skills: Record<string, Skill>) => placeSkills(skills, into, at, l => said.push(l)) }
  }

  test('whole folders, at their commit, and back to it after an edit', async () => {
    const h = home()
    await h.place({ grill: grill(0), root: { repo: `file://${repo}`, commit: commits[0]! } })
    expect(h.read('grill/SKILL.md')).toBe('grill one\n')
    expect(h.read('grill/more/notes.md')).toBe('notes one\n')
    expect(readdirSync(join(h.into, 'root')).sort()).toEqual(['SKILL.md', 'skills'])
    expect(h.said).toEqual(['skills: grill, root, from the chart'])
    writeFileSync(join(h.into, 'grill', 'SKILL.md'), 'mine now')
    writeFileSync(join(h.into, 'grill', 'extra.md'), 'mine')
    await h.place({ grill: grill(0) })
    expect(h.read('grill/SKILL.md')).toBe('grill one\n')
    expect(existsSync(join(h.into, 'grill', 'extra.md'))).toBe(false)
    // another commit in the chart
    await h.place({ grill: grill(1) })
    expect(h.read('grill/SKILL.md')).toBe('grill two\n')
  })

  test('one the chart drops goes, and one the agent installed stays', async () => {
    const h = home()
    mkdirSync(join(h.into, 'own'))
    writeFileSync(join(h.into, 'own', 'SKILL.md'), 'own')
    await h.place({ grill: grill(0) })
    await h.place({})
    expect(readdirSync(h.into)).toEqual(['own'])
  })

  test("the agent's own of the same name is set aside, once", async () => {
    const h = home()
    mkdirSync(join(h.into, 'grill'))
    writeFileSync(join(h.into, 'grill', 'SKILL.md'), 'own')
    await h.place({ grill: grill(0) })
    await h.place({ grill: grill(0) })
    expect(h.read('grill/SKILL.md')).toBe('grill one\n')
    const aside = join(h.at, '.local', 'state', 'wstack', 'skills-replaced')
    expect(readdirSync(aside)).toHaveLength(1)
    expect(readFileSync(join(aside, readdirSync(aside)[0]!, 'SKILL.md'), 'utf8')).toBe('own')
  })

  test("what can't be fetched is said, and leaves the others and the copy from before", async () => {
    const h = home()
    await h.place({ grill: grill(0) })
    rmSync(join(h.at, '.cache'), { recursive: true })
    await h.place({ grill: { ...grill(0), commit: '0'.repeat(40) }, empty: { ...grill(0), path: 'skills' }, root: { repo: `file://${repo}`, commit: commits[0]! } })
    expect(h.read('grill/SKILL.md')).toBe('grill one\n')
    expect(h.read('root/SKILL.md')).toBe('the root\n')
    expect(existsSync(join(h.into, 'empty'))).toBe(false)
    expect(h.said.find(l => l.startsWith('skills: grill could not'))).toEndWith('; the one from before stays')
    expect(h.said).toContain('skills: empty could not be put in place (there is no SKILL.md in skills)')
    expect(readdirSync(join(h.at, '.cache', 'wstack', 'skills')).filter(f => f.startsWith('.fetching'))).toEqual([])
  })
})

describe("the chart's MCP servers", () => {
  test("the agent's secrets are filled in, and a server without its secret is left out", () => {
    const dir = temp()
    writeFileSync(join(dir, 'linear'), 'lin_123\n')
    const said: string[] = []
    const servers = withSecrets(
      {
        linear: { url: 'https://mcp.example.com', headers: { Authorization: 'Bearer ${secret:linear}' } },
        files: { command: 'npx', args: ['server', '--key=${secret:linear}'], env: { KEY: '${secret:linear}', HOME: '${HOME}' } },
        none: { url: 'https://other.example.com', headers: { Authorization: '${secret:other}' } },
      },
      l => said.push(l),
      dir,
    )
    expect(servers).toEqual({
      linear: { url: 'https://mcp.example.com', headers: { Authorization: 'Bearer lin_123' } },
      files: { command: 'npx', args: ['server', '--key=lin_123'], env: { KEY: 'lin_123', HOME: '${HOME}' } },
    })
    expect(said).toEqual(["the MCP server none is left out: there is no secret other (the agent's secrets in the chart)"])
  })
})
