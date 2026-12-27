import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// renders the chart with airlock on and checks its two pods and what each may hold and reach.
// Needs helm on PATH; skipped without it.
const helm = Bun.which('helm') !== null
const chart = join(import.meta.dir, '..')

type Obj = { kind: string; metadata: { name: string; labels?: Record<string, string> }; data?: Record<string, string>; spec?: any }

function render(values: object): Obj[] {
  const file = join(mkdtempSync(join(tmpdir(), 'chart-')), 'values.json')
  writeFileSync(file, JSON.stringify(values))
  const result = Bun.spawnSync(['helm', 'template', 'crew', chart, '-n', 'crew', '-f', file], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  const docs = Bun.YAML.parse(result.stdout.toString()) as Obj[] | Obj
  return (Array.isArray(docs) ? docs : [docs]).filter(Boolean)
}

const find = (docs: Obj[], kind: string, name: string) => {
  const found = docs.find(d => d.kind === kind && d.metadata.name === name)
  if (!found) throw new Error(`no ${kind}/${name}`)
  return found
}
const pod = (d: Obj) => d.spec.template.spec
const container = (d: Obj) => pod(d).containers[0]

const office = {
  // images built and loaded by hand, as wstack-<part>:latest (the default is the release's on ghcr.io)
  images: { registry: '', tag: 'latest' },
  admins: ['1'],
  servers: ['900'],
  bot: { enabled: true, opsChannel: '700' },
  agents: [
    { id: 'ada', name: 'Ada', botId: '101' },
    { id: 'bo', name: 'Bo', botId: '102' },
  ],
  programs: {
    airlock: { enabled: true, agent: 'ada', github: { login: 'ada-bot', owners: [42], repos: ['owner/*'] } },
  },
}

describe.skipIf(!helm)('airlock in the chart', () => {
  test('off by default: nothing of it renders', () => {
    const docs = render({ ...office, programs: {} })
    expect(docs.some(d => d.metadata.name.startsWith('airlock'))).toBe(false)
    expect(Object.keys(find(docs, 'Secret', 'programs').data!)).not.toContain('airlock')
  })

  test('airlock: its own pod with the GitHub token, its program token and its own volume', () => {
    const docs = render(office)
    const airlock = find(docs, 'Deployment', 'airlock')
    expect(airlock.spec.strategy).toEqual({ type: 'Recreate' })
    expect(pod(airlock).automountServiceAccountToken).toBe(false)
    expect(container(airlock).image).toBe('wstack-program:latest')
    expect(container(airlock).command).toEqual(['bun', '/opt/wstack/programs/airlock/src/airlock.ts'])
    expect(container(airlock).env).toEqual([
      { name: 'AIRLOCK_CONFIG', value: '/config/airlock.json' },
      { name: 'WSTACK_POST_OFFICE', value: 'http://manager.crew.svc:8765' },
      { name: 'WSTACK_PROGRAM_TOKEN', valueFrom: { secretKeyRef: { name: 'programs', key: 'airlock' } } },
      { name: 'GITHUB_TOKEN', valueFrom: { secretKeyRef: { name: 'airlock-github', key: 'GH_TOKEN' } } },
    ])
    // no Claude login, no agent's home: only its config and its own volume
    expect(container(airlock).envFrom).toBeUndefined()
    expect(pod(airlock).volumes).toEqual([
      { name: 'config', configMap: { name: 'airlock' } },
      { name: 'data', persistentVolumeClaim: { claimName: 'airlock-data' } },
    ])
    expect(find(docs, 'PersistentVolumeClaim', 'airlock-data').spec.resources.requests.storage).toBe('64Mi')
    expect(JSON.parse(find(docs, 'ConfigMap', 'airlock').data!['airlock.json']!)).toEqual({
      agent: 'ada',
      agentName: 'Ada',
      dataDir: '/data',
      intake: 'http://airlock-intake.crew.svc:8767',
      admins: ['1'],
      github: { login: 'ada-bot', owners: [42], repos: ['owner/*'] },
    })
    // the post office knows its token, so its messages to the agent come from "airlock"
    const manager = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(manager.postOffice.programs).toContainEqual({ name: 'airlock', tokenFile: '/secrets/programs/airlock', dms: true })
    expect(Object.keys(find(docs, 'Secret', 'programs').data!)).toContain('airlock')
    // a token kept elsewhere
    const other = render({ ...office, programs: { airlock: { ...office.programs.airlock, github: { login: 'ada-bot', secret: 'agent-ada-github' } } } })
    expect(container(find(other, 'Deployment', 'airlock')).env[3].valueFrom.secretKeyRef).toEqual({ name: 'agent-ada-github', key: 'GH_TOKEN' })
  })

  test('the intake: a locked model service with only the Claude login and its own volume', () => {
    const docs = render({ ...office, programs: { airlock: { ...office.programs.airlock, intake: { model: 'sonnet' } } } })
    const intake = find(docs, 'Deployment', 'airlock-intake')
    expect(container(intake).image).toBe('wstack-router:latest')
    expect(container(intake).command).toEqual(['bun', '/opt/wstack/programs/airlock/src/intake-service.ts'])
    expect(container(intake).envFrom).toEqual([{ secretRef: { name: 'claude-login' } }])
    expect(container(intake).env).toEqual([
      { name: 'WSTACK_INTAKE_CONFIG', value: '/config/intake.json' },
      { name: 'IS_SANDBOX', value: '1' },
      // its only way out is the egress proxy, to Anthropic, like the router's
      { name: 'HTTPS_PROXY', value: 'http://egress-proxy.crew.svc:3128' },
      { name: 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', value: '1' },
    ])
    expect(intake.spec.template.metadata.labels['wstack/egress']).toBe('anthropic')
    expect(intake.spec.template.spec.priorityClassName).toBe('wstack-essential')
    expect(pod(intake).automountServiceAccountToken).toBe(false)
    expect(pod(intake).enableServiceLinks).toBe(false)
    expect(container(intake).securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
    expect(pod(intake).volumes).toEqual([
      { name: 'config', configMap: { name: 'airlock-intake' } },
      { name: 'data', persistentVolumeClaim: { claimName: 'airlock-intake-data' } },
    ])
    expect(JSON.parse(find(docs, 'ConfigMap', 'airlock-intake').data!['intake.json']!)).toEqual({ port: 8767, host: '0.0.0.0', model: 'sonnet', agentName: 'Ada', dir: '/data' })
    // labelled for the model services' egress rule
    expect(intake.spec.template.metadata.labels).toMatchObject({ 'wstack/role': 'airlock-intake', 'wstack/model-service': 'true' })
    expect(find(docs, 'Service', 'airlock-intake').spec.ports).toEqual([{ port: 8767 }])
    // haiku unless set
    expect(JSON.parse(find(render(office), 'ConfigMap', 'airlock-intake').data!['intake.json']!).model).toBe('haiku')
  })

  test('only airlock reaches the intake; airlock reaches the intake and https outside the cluster', () => {
    const docs = render(office)
    const intake = find(docs, 'NetworkPolicy', 'airlock-intake')
    expect(intake.spec.podSelector.matchLabels).toEqual({ 'wstack/role': 'airlock-intake' })
    expect(intake.spec.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { 'wstack/role': 'program', 'wstack/agent': 'airlock' } } }], ports: [{ port: 8767 }] }])
    const airlock = find(docs, 'NetworkPolicy', 'airlock')
    expect(find(docs, 'Deployment', 'airlock').spec.template.metadata.labels).toMatchObject(airlock.spec.podSelector.matchLabels)
    expect(airlock.spec.egress[0]).toEqual({ to: [{ podSelector: { matchLabels: { 'wstack/role': 'airlock-intake' } } }], ports: [{ port: 8767 }] })
    expect(airlock.spec.egress[1].to[0].ipBlock.except).toEqual(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'])
    expect(airlock.spec.egress[1].ports).toEqual([{ port: 443, protocol: 'TCP' }])
    // and the programs' rule still holds it: nothing reaches airlock, it reaches the manager
    expect(find(docs, 'NetworkPolicy', 'programs').spec.ingress).toEqual([])
  })

  test('with a channel: posted there for the router, by a manager that knows the channel is airlock\'s; every agent is told', () => {
    const { agent: _, ...rest } = office.programs.airlock
    const values = { ...office, programs: { airlock: { ...rest, channel: '800' } } }
    const docs = render(values)
    const config = JSON.parse(find(docs, 'ConfigMap', 'airlock').data!['airlock.json']!)
    expect(config).toMatchObject({ channel: '800', agentName: 'the agents' })
    expect(config.agent).toBeUndefined()
    const manager = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(manager.postOffice.programs).toContainEqual({ name: 'airlock', tokenFile: '/secrets/programs/airlock', dms: true, channel: '800' })
    for (const id of ['ada', 'bo']) expect(find(docs, 'ConfigMap', `agent-${id}`).data!['policy.md']).toContain('posts it through the office\'s own bot in <#800>')
    // the channel is airlock's: agents can't post there, nor where the patch notes go
    const readOnly = (all: ReturnType<typeof render>) => JSON.parse(find(all, 'ConfigMap', 'manager').data!['mailbox-ada.json']!).readOnly
    expect(readOnly(docs)).toEqual(['800'])
    expect(readOnly(render({ ...values, bot: { ...office.bot, announcements: '701' } }))).toEqual(['701', '800'])
    expect(find(docs, 'ConfigMap', 'agent-ada').data!['policy.md']).toContain("You can't post in that channel.")
    // with one agent, only that one hears of airlock
    const one = render(office)
    expect(readOnly(one)).toBeUndefined()
    expect(find(one, 'ConfigMap', 'agent-ada').data!['policy.md']).toContain('The one exception is airlock (from="airlock")')
    expect(find(one, 'ConfigMap', 'agent-bo').data!['policy.md']).not.toContain('airlock')
    expect(() => render({ ...office, programs: { airlock: { ...rest, agent: 'ada', channel: '800' } } })).toThrow(/both set/)
    expect(() => render({ ...office, programs: { airlock: rest } })).toThrow(/set channel/)
    expect(() => render({ ...office, programs: { airlock: { ...rest, channel: '700' } } })).toThrow(/bot.opsChannel too/)
  })

  test('refused without what it needs: an agent that exists, the office bot, admins, a login', () => {
    const al = office.programs.airlock
    expect(() => render({ ...office, programs: { airlock: { ...al, agent: 'cy' } } })).toThrow(/there is no agent "cy"/)
    expect(() => render({ ...office, bot: { enabled: false } })).toThrow(/needs the office bot/)
    expect(() => render({ ...office, admins: [] })).toThrow(/needs admins/)
    expect(() => render({ ...office, programs: { airlock: { ...al, github: {} } } })).toThrow(/github.login is not set/)
    expect(() => render({ ...office, programs: { airlock: { ...al, github: { login: 'x', owners: ['someone'] } } } })).toThrow()
    expect(() => render({ ...office, programs: { airlock: { ...al, token: 'not-a-value' } } })).toThrow(/additional/i)
  })
})
