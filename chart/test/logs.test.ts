import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// the office's logs. Needs helm on PATH; skipped without it.
const helm = Bun.which('helm') !== null
const chart = join(import.meta.dir, '..')

type Obj = { kind: string; metadata: { name: string }; data?: Record<string, string>; spec?: any }

function render(values: object): Obj[] {
  const file = join(mkdtempSync(join(tmpdir(), 'chart-')), 'values.json')
  writeFileSync(file, JSON.stringify({ admins: ['1'], servers: ['900'], agents: [{ id: 'ada', botId: '101' }, { id: 'bo', botId: '102' }], ...values }))
  const result = Bun.spawnSync(['helm', 'template', 'crew', chart, '-n', 'crew', '-f', file], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return (Bun.YAML.parse(result.stdout.toString()) as Obj[]).filter(Boolean)
}

const find = (docs: Obj[], kind: string, name: string) => {
  const found = docs.find(d => d.kind === kind && d.metadata.name === name)
  if (!found) throw new Error(`no ${kind}/${name}`)
  return found
}
const env = (d: Obj): Record<string, any> => Object.fromEntries(d.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value ?? e.valueFrom?.secretKeyRef]))
const roles = (from: any[]) => from.map(f => f.podSelector.matchLabels)

describe.skipIf(!helm)('logs', () => {
  test('off by default: no store, and no agent sends anything', () => {
    const docs = render({})
    expect(docs.filter(d => /^(agents-(read-)?logs|manager-logs|logs)/.test(d.metadata.name))).toEqual([])
    expect(Object.keys(env(find(docs, 'StatefulSet', 'agent-ada'))).filter(k => k.includes('LOGS'))).toEqual([])
    expect(Object.keys(env(find(docs, 'Deployment', 'manager'))).filter(k => k.includes('LOGS'))).toEqual([])
  })

  const docs = helm ? render({ logs: { enabled: true, readers: ['ada'] } }) : []

  test('each agent sends as itself, and only a reader can ask the store', () => {
    const [ada, bo] = [env(find(docs, 'StatefulSet', 'agent-ada')), env(find(docs, 'StatefulSet', 'agent-bo'))]
    expect(ada.WSTACK_LOGS_URL).toBe('http://logs.crew.svc:8770')
    expect(ada.WSTACK_LOGS_TOKEN).toEqual({ name: 'logs', key: 'ada' })
    expect(bo.WSTACK_LOGS_TOKEN).toEqual({ name: 'logs', key: 'bo' })
    expect(ada.WSTACK_LOGS_STORE_PASSWORD).toEqual({ name: 'logs', key: 'store.reader' })
    expect(bo.WSTACK_LOGS_STORE).toBeUndefined()
    expect(bo.WSTACK_LOGS_STORE_PASSWORD).toBeUndefined()
    const secret = find(docs, 'Secret', 'logs').data!
    expect(Object.keys(secret).sort()).toEqual(['ada', 'bo', 'office.manager', 'store.collector', 'store.reader'])
    expect(new Set(Object.values(secret)).size).toBe(5)
  })

  test('the collector is given the agents’ tokens and not the reader’s password', () => {
    const collector = find(docs, 'Deployment', 'logs')
    expect(collector.spec.template.spec.volumes.find((v: any) => v.name === 'tokens').secret.items).toEqual([{ key: 'ada', path: 'ada' }, { key: 'bo', path: 'bo' }])
    expect(JSON.stringify(collector)).not.toContain('store.reader')
  })

  test('the manager says what the office did, with a token no agent has', () => {
    const token = { name: 'logs', key: 'office.manager' }
    const manager = env(find(docs, 'Deployment', 'manager'))
    expect([manager.WSTACK_LOGS_URL, manager.WSTACK_LOGS_TOKEN]).toEqual(['http://logs.crew.svc:8770', token])
    expect(env(find(docs, 'Deployment', 'logs')).WSTACK_LOGS_OFFICE_TOKEN).toEqual(token)
    for (const id of ['ada', 'bo']) expect(JSON.stringify(find(docs, 'StatefulSet', `agent-${id}`))).not.toContain('office.manager')
    const way = find(docs, 'NetworkPolicy', 'manager-logs').spec
    expect(way.podSelector.matchLabels).toEqual({ 'wstack/role': 'manager' })
    expect(roles(way.egress[0].to)).toEqual([{ 'wstack/role': 'logs' }])
  })

  test('who reaches what', () => {
    const store = find(docs, 'NetworkPolicy', 'logs-store').spec
    expect(roles(store.ingress[0].from)).toEqual([{ 'wstack/role': 'logs' }, { 'wstack/role': 'agent', 'wstack/reads-logs': 'true' }])
    expect(store.egress).toEqual([])
    expect(roles(find(docs, 'NetworkPolicy', 'logs').spec.ingress[0].from)).toEqual([{ 'wstack/role': 'agent' }, { 'wstack/role': 'manager' }])
    const label = (id: string) => find(docs, 'StatefulSet', `agent-${id}`).spec.template.metadata.labels['wstack/reads-logs']
    expect([label('ada'), label('bo')]).toEqual(['true', undefined])
  })

  test('the store has no default user, and its reader can only read the logs', () => {
    const users = find(docs, 'ConfigMap', 'logs-store').data!['users.xml']!
    expect(users).toContain('<default remove="remove"/>')
    expect(users.match(/GRANT [^<]+/g)).toEqual(['GRANT ALL ON wstack.*', 'GRANT SELECT ON wstack.*'])
  })

  test('every agent is told its transcripts are kept, and a reader how to ask', () => {
    const told = (id: string) => find(docs, 'ConfigMap', `agent-${id}`).data!['policy.md']!
    expect(told('bo')).toContain('The office keeps logs')
    expect(told('bo')).not.toContain('wstack-logs')
    expect(told('ada')).toContain('`wstack-logs "SELECT ..."`')
  })

  test('a reader has to be an agent', () => {
    expect(() => render({ logs: { enabled: true, readers: ['eve'] } })).toThrow('there is no agent eve')
  })
})
