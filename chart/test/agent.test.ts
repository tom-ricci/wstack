import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// the agents themselves: who they are told they are, their user, identity, login, /shared and
// secrets. Renders the chart with helm; skipped without it.
const helm = Bun.which('helm') !== null
const chart = join(import.meta.dir, '..')

type Obj = { kind: string; metadata: { name: string; annotations?: Record<string, string> }; data?: Record<string, string>; spec?: any }

function render(values: object): Obj[] {
  const file = join(mkdtempSync(join(tmpdir(), 'chart-')), 'values.json')
  writeFileSync(file, JSON.stringify(values))
  const result = Bun.spawnSync(['helm', 'template', 'office', chart, '-n', 'office', '-f', file], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  const docs = Bun.YAML.parse(result.stdout.toString()) as Obj[] | Obj
  return (Array.isArray(docs) ? docs : [docs]).filter(Boolean)
}
const find = (docs: Obj[], kind: string, name: string) => {
  const found = docs.find(d => d.kind === kind && d.metadata.name === name)
  if (!found) throw new Error(`no ${kind}/${name}`)
  return found
}
const pod = (docs: Obj[], id: string) => find(docs, 'StatefulSet', `agent-${id}`).spec.template.spec
const env = (docs: Obj[], id: string): Record<string, string> =>
  Object.fromEntries(pod(docs, id).containers[0].env.filter((e: any) => 'value' in e).map((e: any) => [e.name, e.value]))
const intro = (docs: Obj[], id: string) => find(docs, 'ConfigMap', `agent-${id}`).data!['policy.md']!

const office = {
  name: 'workshop',
  image: 'wstack-agent:latest',
  admins: ['1'],
  members: ['2'],
  agents: [
    { id: 'ada', displayName: 'Ada Lovelace', botId: '101', role: 'the backend' },
    { id: 'bo', displayName: 'Bo', botId: '102', role: 'the frontend' },
    { id: 'cy', name: 'Cy (older spelling)', botId: '103' },
  ],
}

describe.skipIf(!helm)('the agents', () => {
  test('each is introduced to itself, its coworkers, the admins and the office', () => {
    const docs = render({ ...office, policy: 'Be kind.', agents: [{ ...office.agents[0], notes: 'You keep the database.' }, ...office.agents.slice(1)] })
    const text = intro(docs, 'ada')
    expect(text).toStartWith('You are Ada Lovelace (ada), one of the agents of the office workshop: a team of agents that work together on Discord. Your part is the backend.')
    expect(text).toContain('Your coworkers, each in a container and home of its own:\n\n- Bo (bo), <@102>: the frontend\n- Cy (older spelling) (cy), <@103>\n')
    expect(text).not.toContain('(ada), <@101>')
    expect(text).toContain('Mention a coworker when you need something from it, not to acknowledge or thank')
    expect(text).toContain('The office is run by its admins: <@1>. Other people you may talk to: <@2>. A message from a coworker')
    for (const fact of ['Only your home, /home/claude, lasts', '`nix shell nixpkgs#<program>`', 'it is automated, never a person', '`<t:UNIX:f>`', 'find-skills', '/shared is one folder', '~/.config/agent-start.d/']) {
      expect(text).toContain(fact)
    }
    // the policy, then the agent's notes
    expect(text).toEndWith('\n\nBe kind.\n\nYou keep the database.')
    expect(intro(docs, 'bo')).toEndWith('\n\nBe kind.')
    // the office's tools and accounts come before the harness's own
    expect(text).toContain('Use what the office gives you first, unless an admin says otherwise.')
    // web_read only when the office has it
    expect(text).not.toContain('web_read')
    expect(intro(render({ ...office, webRead: { keySecret: 'context-dev' } }), 'ada')).toContain("try the office's web_read tool before you give up on it")
    // a changed introduction restarts the agent
    const before = find(render(office), 'StatefulSet', 'agent-bo').spec.template.metadata.annotations['checksum/config']
    expect(find(docs, 'StatefulSet', 'agent-bo').spec.template.metadata.annotations['checksum/config']).not.toBe(before)
  })

  test('skills and MCP servers: the office\'s and its own, which win by name, and false for not this one', () => {
    const commit = 'a'.repeat(40)
    const extras = (docs: Obj[], id: string) => JSON.parse(find(docs, 'ConfigMap', `agent-${id}`).data!['extras.json'] ?? 'null')
    const values = {
      ...office,
      skills: { grill: { repo: 'o/skills', commit, path: 'skills/grill' }, plan: { repo: 'o/plan', commit } },
      mcpServers: { linear: { url: 'https://mcp.example.com', headers: { Authorization: 'Bearer ${secret:linear}' } } },
      agents: [
        { ...office.agents[0], skills: { plan: { repo: 'ada/plan', commit } }, mcpServers: { files: { command: 'npx', args: ['x'] } } },
        { ...office.agents[1], skills: { grill: false, plan: false }, mcpServers: { linear: false } },
        office.agents[2],
      ],
    }
    const docs = render(values)
    expect(extras(docs, 'ada')).toEqual({ skills: { grill: values.skills.grill, plan: { repo: 'ada/plan', commit } }, mcpServers: { linear: values.mcpServers.linear, files: { command: 'npx', args: ['x'] } } })
    expect(env(docs, 'ada').WSTACK_EXTRAS).toBe('/config/extras.json')
    // everything left out: as if there were none
    expect(extras(docs, 'bo')).toBeNull()
    expect(env(docs, 'bo').WSTACK_EXTRAS).toBeUndefined()
    expect(extras(docs, 'cy')).toEqual({ skills: values.skills, mcpServers: values.mcpServers })
    // a changed one restarts the agent, and an office without any is as it was before there were any
    const sum = (docs: Obj[], id: string) => find(docs, 'StatefulSet', `agent-${id}`).spec.template.metadata.annotations['checksum/config']
    const plain = render(office)
    expect(sum(docs, 'cy')).not.toBe(sum(plain, 'cy'))
    expect(sum(docs, 'bo')).toBe(sum(plain, 'bo'))
    // a branch or a short commit isn't pinned, and discord is the office's own
    for (const wrong of [{ skills: { x: { repo: 'o/x', commit: 'main' } } }, { skills: { x: { repo: 'o/x', commit, path: '../x' } } }, { mcpServers: { discord: { url: 'https://x.example.com' } } }, { mcpServers: { x: { url: 'https://x', command: 'y' } } }]) {
      expect(() => render({ ...office, ...wrong })).toThrow()
    }
  })

  test("a coworker without a botId: introduced without a mention (the manager reads its id from its token)", () => {
    const docs = render({ ...office, agents: [...office.agents, { id: 'dee', displayName: 'Dee', role: 'the tests' }] })
    expect(intro(docs, 'ada')).toContain('- Cy (older spelling) (cy), <@103>\n- Dee (dee): the tests\n')
    const manager = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(manager.agents.map((a: { id: string; mailbox: string }) => [a.mailbox, a.id])).toEqual([['ada', '101'], ['bo', '102'], ['cy', '103'], ['dee', '']])
    // the mailboxes know their coworkers' bots by the ids given; the manager adds the rest
    const mailbox = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['mailbox-ada.json']!)
    expect(mailbox.agents).toEqual(['102', '103'])
  })

  test("an agent's own policy replaces the office's; a lone agent has no coworkers", () => {
    const docs = render({ image: 'x', admins: [], policy: 'Office rules.', agents: [{ id: 'solo', botId: '1', policy: 'My rules.' }] })
    const text = intro(docs, 'solo')
    expect(text).toStartWith('You are solo (solo), one of the agents of a wstack office')
    expect(text).toContain("You are the office's only agent for now.")
    expect(text).not.toContain('admins:')
    expect(text).toEndWith('\n\nMy rules.')
    expect(text).not.toContain('Office rules.')
  })

  test('runs as claude (1500), its home at /home/claude', () => {
    const spec = pod(render(office), 'ada')
    expect(spec.securityContext).toEqual({ runAsUser: 1500, runAsGroup: 1500, runAsNonRoot: true, fsGroup: 1500, fsGroupChangePolicy: 'OnRootMismatch' })
    expect(spec.containers[0].volumeMounts).toContainEqual({ name: 'home', mountPath: '/home/claude' })
    expect(spec.containers[0].volumeMounts).toContainEqual({ name: 'config', mountPath: '/etc/claude-code/CLAUDE.md', subPath: 'policy.md', readOnly: true })
  })

  test('its identity, git and GitHub settings, and the office version for the notices', () => {
    const docs = render({
      ...office,
      git: { email: 'bot@users.noreply.example.com' },
      github: { login: 'office-bot' },
      agents: [{ ...office.agents[0], git: { email: 'ada@example.com' }, github: { login: 'ada-bot' } }, office.agents[1]],
    })
    expect(env(docs, 'ada')).toMatchObject({ WSTACK_AGENT_ID: 'ada', WSTACK_DISPLAY_NAME: 'Ada Lovelace', WSTACK_GIT_EMAIL: 'ada@example.com', WSTACK_GITHUB_LOGIN: 'ada-bot' })
    expect(env(docs, 'bo')).toMatchObject({ WSTACK_DISPLAY_NAME: 'Bo', WSTACK_GIT_EMAIL: 'bot@users.noreply.example.com', WSTACK_GITHUB_LOGIN: 'office-bot' })
    const { version } = Bun.YAML.parse(readFileSync(join(chart, 'Chart.yaml'), 'utf8')) as { version: string }
    expect(env(docs, 'bo').WSTACK_OFFICE_VERSION).toBe(version)
    // nothing set: no email (the entrypoint makes a placeholder) and no login
    expect(env(render(office), 'ada').WSTACK_GIT_EMAIL).toBeUndefined()
  })

  test("the office's images are pulled IfNotPresent, or Never when they are loaded into the node", () => {
    const policies = (docs: Obj[]) =>
      docs.flatMap(d => (d.spec?.template?.spec?.containers ?? []).filter((c: any) => /wstack-/.test(c.image)).map((c: any) => c.imagePullPolicy))
    expect(new Set(policies(render(office)))).toEqual(new Set(['IfNotPresent']))
    const loaded = policies(render({ ...office, images: { registry: '', tag: 'latest', pullPolicy: 'Never' } }))
    expect(loaded.length).toBeGreaterThan(3)
    expect(new Set(loaded)).toEqual(new Set(['Never']))
  })

  test('the harness: claude by default, the office\'s, or the agent\'s own; a Codex agent gets the Codex model and effort', () => {
    const plain = render(office)
    expect(env(plain, 'ada').WSTACK_HARNESS).toBe('claude')
    const docs = render({
      ...office,
      model: 'opus',
      effort: 'high',
      codex: { model: 'gpt-6.3-astra', effort: 'medium' },
      agents: [{ ...office.agents[0], harness: 'codex', effort: 'max' }, office.agents[1]],
    })
    expect(env(docs, 'ada')).toMatchObject({ WSTACK_HARNESS: 'codex', WSTACK_CODEX_MODEL: 'gpt-6.3-astra', WSTACK_CODEX_EFFORT: 'max' })
    // a Claude model is no use to Codex
    expect(env(docs, 'ada').ANTHROPIC_MODEL).toBeUndefined()
    expect(env(docs, 'bo')).toMatchObject({ WSTACK_HARNESS: 'claude', ANTHROPIC_MODEL: 'opus', CLAUDE_CODE_EFFORT_LEVEL: 'high' })
    expect(env(docs, 'bo').WSTACK_CODEX_MODEL).toBeUndefined()
    // the whole office on Codex, with the chart's default model
    const all = render({ ...office, harness: 'codex' })
    expect(env(all, 'bo')).toMatchObject({ WSTACK_HARNESS: 'codex', WSTACK_CODEX_MODEL: 'gpt-6.3-astra' })
    // told it is one of the office's agents, not which harness it runs on
    expect(intro(docs, 'ada')).toContain('one of the agents of the office workshop')
  })

  test("the app tools that needn't ask reach the Codex agents only", () => {
    const allowedAppTools = { connector_sound: ['sound.generate_audio'] }
    const docs = render({ ...office, codex: { allowedAppTools }, agents: [{ ...office.agents[0], harness: 'codex' }, office.agents[1]] })
    expect(JSON.parse(env(docs, 'ada').WSTACK_CODEX_ALLOWED_APP_TOOLS!)).toEqual(allowedAppTools)
    expect(env(docs, 'bo').WSTACK_CODEX_ALLOWED_APP_TOOLS).toBeUndefined()
    // none by default, and the rule for all apps can't be changed through it
    expect(env(render({ ...office, harness: 'codex' }), 'ada').WSTACK_CODEX_ALLOWED_APP_TOOLS).toBeUndefined()
    expect(() => render({ ...office, codex: { allowedAppTools: { _default: ['x'] } } })).toThrow()
    expect(() => render({ ...office, codex: { allowedAppTools: { connector_sound: true } } })).toThrow()
  })

  test('fast mode: the office\'s, the agent\'s own true or false over it', () => {
    const off = render(office)
    expect(env(off, 'ada').WSTACK_FAST).toBeUndefined()
    const docs = render({ ...office, fast: true, agents: [office.agents[0], { ...office.agents[1], fast: false }] })
    expect(env(docs, 'ada').WSTACK_FAST).toBe('1')
    expect(env(docs, 'bo').WSTACK_FAST).toBeUndefined()
    const own = render({ ...office, agents: [{ ...office.agents[0], harness: 'codex', fast: true }, office.agents[1]] })
    expect(env(own, 'ada').WSTACK_FAST).toBe('1')
    expect(env(own, 'bo').WSTACK_FAST).toBeUndefined()
  })

  test('permissions: the office\'s, the agent\'s own over it', () => {
    expect(env(render(office), 'ada').WSTACK_PERMISSIONS).toBe('bypass')
    const docs = render({ ...office, permissions: 'auto', agents: [office.agents[0], { ...office.agents[1], permissions: 'ask' }] })
    expect(env(docs, 'ada').WSTACK_PERMISSIONS).toBe('auto')
    expect(env(docs, 'bo').WSTACK_PERMISSIONS).toBe('ask')
  })

  test("permissionRetries: 5, the office's, the agent's own over it, 0 among them", () => {
    expect(env(render(office), 'ada').WSTACK_PERMISSION_RETRIES).toBe('5')
    const docs = render({ ...office, permissionRetries: 2, agents: [office.agents[0], { ...office.agents[1], permissionRetries: 0 }] })
    expect(env(docs, 'ada').WSTACK_PERMISSION_RETRIES).toBe('2')
    expect(env(docs, 'bo').WSTACK_PERMISSION_RETRIES).toBe('0')
  })

  test("subagents: the office's, each key the agent's own over it, in its harness's terms", () => {
    const off = env(render(office), 'ada')
    expect(off.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBeUndefined()
    expect(off.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBeUndefined()
    const docs = render({
      ...office,
      subagents: { concurrent: 20, depth: 3 },
      agents: [{ ...office.agents[0], subagents: { concurrent: 4 } }, { ...office.agents[1], harness: 'codex' }],
    })
    expect(env(docs, 'ada')).toMatchObject({ CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '4', CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '3' })
    expect(env(docs, 'bo')).toMatchObject({ WSTACK_CODEX_SUBAGENTS: '20', WSTACK_CODEX_SUBAGENT_DEPTH: '3' })
    expect(env(docs, 'bo').CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBeUndefined()
  })

  test('model and effort: the office default, each key the agent\'s own when it has one', () => {
    const docs = render({
      ...office,
      model: 'opus',
      effort: 'high',
      env: { ANTHROPIC_MODEL: 'haiku', OTHER: 'office' },
      agents: [{ ...office.agents[0], model: 'sonnet' }, { ...office.agents[1], env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' } }],
    })
    expect(env(docs, 'ada')).toMatchObject({ ANTHROPIC_MODEL: 'sonnet', CLAUDE_CODE_EFFORT_LEVEL: 'high', OTHER: 'office' })
    expect(env(docs, 'bo')).toMatchObject({ ANTHROPIC_MODEL: 'opus', CLAUDE_CODE_EFFORT_LEVEL: 'low' })
    // each name once
    const names = pod(docs, 'ada').containers[0].env.map((e: any) => e.name)
    expect(new Set(names).size).toBe(names.length)
  })

  test('Remote Control under its displayName, or a name of its own', () => {
    const docs = render({ ...office, agents: [{ ...office.agents[0], remoteControl: true }, { ...office.agents[1], remoteControl: 'Bo at work' }] })
    expect(env(docs, 'ada')).toMatchObject({ WSTACK_REMOTE_CONTROL: 'Ada Lovelace', CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX: 'Ada Lovelace' })
    expect(env(docs, 'bo').WSTACK_REMOTE_CONTROL).toBe('Bo at work')
    // the office token still comes; the entrypoint drops it when the home has a full login
    expect(pod(docs, 'ada').containers[0].envFrom).toEqual([{ secretRef: { name: 'claude-login' } }])
    expect(env(render(office), 'ada').WSTACK_REMOTE_CONTROL).toBeUndefined()
  })

  test('/shared: a volume kept across uninstalls, or a folder on the node', () => {
    const docs = render(office)
    const claim = find(docs, 'PersistentVolumeClaim', 'shared')
    expect(claim.metadata.annotations).toEqual({ 'helm.sh/resource-policy': 'keep' })
    expect(claim.spec).toEqual({ accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '10Gi' } } })
    for (const id of ['ada', 'bo']) {
      expect(pod(docs, id).containers[0].volumeMounts).toContainEqual({ name: 'shared', mountPath: '/shared' })
      expect(pod(docs, id).volumes).toContainEqual({ name: 'shared', persistentVolumeClaim: { claimName: 'shared' } })
    }
    const many = find(render({ ...office, shared: { storage: '50Gi', accessMode: 'ReadWriteMany' } }), 'PersistentVolumeClaim', 'shared')
    expect(many.spec).toEqual({ accessModes: ['ReadWriteMany'], resources: { requests: { storage: '50Gi' } } })
    const onNode = render({ ...office, shared: { hostPath: '/srv/agents/shared' } })
    expect(onNode.some(d => d.kind === 'PersistentVolumeClaim' && d.metadata.name === 'shared')).toBe(false)
    expect(pod(onNode, 'ada').volumes).toContainEqual({ name: 'shared', hostPath: { path: '/srv/agents/shared', type: 'Directory' } })
  })

  test('the GitHub token and the secrets, as read-only files', () => {
    const docs = render({ ...office, agents: [{ ...office.agents[0], secrets: { 'openai-key': 'OPENAI_API_KEY', 'deploy.pem': 'deploy-key' } }, office.agents[1]] })
    const ada = pod(docs, 'ada')
    expect(ada.volumes).toContainEqual({ name: 'github', secret: { secretName: 'github-ada', optional: true, defaultMode: 0o440, items: [{ key: 'token', path: 'token' }] } })
    expect(ada.volumes).toContainEqual({
      name: 'secrets',
      secret: { secretName: 'secrets-ada', defaultMode: 0o440, items: [{ key: 'deploy-key', path: 'deploy.pem' }, { key: 'OPENAI_API_KEY', path: 'openai-key' }] },
    })
    expect(ada.containers[0].volumeMounts).toContainEqual({ name: 'github', mountPath: '/run/wstack/github', readOnly: true })
    expect(ada.containers[0].volumeMounts).toContainEqual({ name: 'secrets', mountPath: '/run/wstack/secrets', readOnly: true })
    expect(intro(docs, 'ada')).toContain('Your secrets are files in /run/wstack/secrets: deploy.pem, openai-key.')
    // an agent with none has no such volume
    expect(pod(docs, 'bo').volumes.some((v: any) => v.name === 'secrets')).toBe(false)
  })

  test('its own CLAUDE.md in ~/desk only when it has instructions', () => {
    const docs = render({ ...office, agents: [{ ...office.agents[0], instructions: 'Use tabs.' }, office.agents[1]] })
    expect(find(docs, 'ConfigMap', 'agent-ada').data!['CLAUDE.md']).toBe('Use tabs.')
    expect(env(docs, 'ada').AGENT_INSTRUCTIONS).toBe('/config/CLAUDE.md')
    expect(find(docs, 'ConfigMap', 'agent-bo').data!['CLAUDE.md']).toBeUndefined()
    expect(env(docs, 'bo').AGENT_INSTRUCTIONS).toBeUndefined()
  })

  test('the schema: an id is a DNS label of at most 32, and secret files are plain names', () => {
    const one = (agent: object) => () => render({ image: 'x', admins: [], agents: [{ id: 'ada', botId: '1', ...agent }] })
    expect(one({ id: 'a'.repeat(32) })).not.toThrow()
    expect(one({ id: 'a'.repeat(33) })).toThrow(/does not match pattern/)
    expect(one({ id: '-ada' })).toThrow(/does not match pattern/)
    expect(one({ secrets: { '../escape': 'key' } })).toThrow()
    expect(one({ remoteControl: true })).not.toThrow()
  })
})
