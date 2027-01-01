import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Clickhouse } from '../../parts/logs/clickhouse.ts'
import { SCHEMA } from '../../parts/logs/schema.ts'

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
    // bo reads its own, with its token
    expect(bo.WSTACK_LOGS_STORE).toBe('http://logs-store.crew.svc:8123')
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
    expect(roles(store.ingress[0].from)).toEqual([{ 'wstack/role': 'logs' }, { 'wstack/role': 'agent' }])
    expect(store.egress).toEqual([])
    expect(roles(find(docs, 'NetworkPolicy', 'logs').spec.ingress[0].from)).toEqual([{ 'wstack/role': 'agent' }, { 'wstack/role': 'manager' }])
    const way = find(docs, 'NetworkPolicy', 'agents-logs').spec
    expect(way.podSelector.matchLabels).toEqual({ 'wstack/role': 'agent' })
    expect(way.egress.map((e: any) => [e.to[0].podSelector.matchLabels['wstack/role'], e.ports[0].port])).toEqual([['logs', 8770], ['logs-store', 8123]])
  })

  test('the store has no default user, and its reader can only read the logs', () => {
    const users = find(docs, 'ConfigMap', 'logs-store').data!['users.xml']!
    expect(users).toContain('<default remove="remove"/>')
    expect(users.match(/GRANT [^<]+ON wstack\.\*/g)).toEqual(['GRANT ALL ON wstack.*', 'GRANT SELECT ON wstack.*'])
  })

  test('an agent has a user of its own, with its token, that sees its rows in every table it may read', () => {
    const users = find(docs, 'ConfigMap', 'logs-store').data!['users.xml']!
    const bo = users.match(/<agent-bo>[^]*<\/agent-bo>/)![0]
    expect(bo).toContain('<password from_env="AGENT_bo"/>')
    expect(bo).toContain('<profile>reader</profile>')
    expect(env(find(docs, 'StatefulSet', 'logs-store')).AGENT_bo).toEqual({ name: 'logs', key: 'bo' })
    const granted = [...bo.matchAll(/GRANT SELECT ON wstack\.(\w+)</g)].map(m => m[1]!)
    expect(bo.match(/GRANT/g)!.length).toBe(granted.length)
    const filtered = [...bo.matchAll(/<(\w+)><filter>agent = 'bo'<\/filter><\/\1>/g)].map(m => m[1]!)
    // every table with an agent in it is filtered, and what isn't filtered is a view
    const made = (kind: string) => SCHEMA.flatMap(s => s.match(new RegExp(`^CREATE ${kind} wstack\\.(\\w+)`))?.[1] ?? [])
    expect(filtered.sort()).toEqual(made('TABLE IF NOT EXISTS').filter(t => t !== 'meta').sort())
    expect(granted.filter(t => !filtered.includes(t)).sort()).toEqual(made('OR REPLACE VIEW').filter(v => v !== 'decisions').sort())
  })

  test('every agent is told its transcripts are kept, and how to ask for its own or everyone\'s', () => {
    const told = (id: string) => find(docs, 'ConfigMap', `agent-${id}`).data!['policy.md']!
    expect(told('bo')).toContain('The office keeps logs')
    expect(told('bo')).toContain('You may read your own, with `wstack-logs "SELECT ..."`')
    expect(told('ada')).toContain('You may read everyone\'s, with `wstack-logs "SELECT ..."`')
  })

  // the store itself, as the chart sets it up. Needs clickhouse on PATH too
  test.skipIf(!Bun.which('clickhouse'))('the store shows an agent its own rows and nobody else\'s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'store-'))
    const config = find(docs, 'ConfigMap', 'logs-store').data!
    const port = 20000 + Math.floor(Math.random() * 10000)
    // in the image these files go over its own, which have the default user, profile and quota
    writeFileSync(join(dir, 'users.xml'), config['users.xml']!.replace('<default remove="remove"/>', '').replace('<profiles>', '<quotas><default/></quotas><profiles><default/>'))
    writeFileSync(join(dir, 'config.xml'), config['config.xml']!.replace('<clickhouse>', `<clickhouse><path>${dir}/data/</path><http_port>${port}</http_port><users_config>users.xml</users_config>`))
    const server = Bun.spawn(['clickhouse', 'server', `--config-file=${dir}/config.xml`], {
      cwd: dir,
      env: { ...process.env, COLLECTOR_PASSWORD: 'c', READER_PASSWORD: 'r', AGENT_ada: 'a', AGENT_bo: 'b' },
      stdout: 'ignore',
      stderr: Bun.file(join(dir, 'server.log')),
    })
    try {
      const as = (user: string, password: string) => new Clickhouse({ url: `http://127.0.0.1:${port}?database=wstack`, user, password })
      const up = async () => (await fetch(`http://127.0.0.1:${port}/ping`).catch(() => null))?.ok
      for (let i = 0; i < 300 && !(await up()) && server.exitCode === null; i++) await Bun.sleep(100)
      const collector = new Clickhouse({ url: `http://127.0.0.1:${port}`, user: 'collector', password: 'c' })
      for (const statement of SCHEMA) await collector.run(statement)
      const ts = '2026-12-22 03:00:00.000'
      for (const agent of ['ada', 'bo']) {
        await collector.insert('wstack.raw', [{ agent, file: 'f', offset: 0, ts, line: `${agent} raw` }])
        await collector.insert('wstack.blocks', [{ agent, message_id: 'm', uuid: 'u', ts, kind: 'text', text: `${agent} said`, input_tokens: 1 }])
        await collector.insert('wstack.tool_calls', [{ agent, tool_id: 't', ts, name: 'Bash', command: `${agent} ran`, nix_packages: [`${agent}-package`] }])
        await collector.insert('wstack.tool_starts', [{ agent, tool_id: 't', ts }])
        await collector.insert('wstack.tool_results', [{ agent, tool_id: 't', ts, prompt_id: 'p', missing: [`${agent}-program`] }])
        await collector.insert('wstack.prompts', [{ agent, uuid: 'u', ts, prompt_id: 'p', text: `${agent} was asked` }])
        await collector.insert('wstack.events', [{ agent, ts, source: 'office', name: 'decision', id: 'e', attrs: { reason: `about ${agent}` } }])
        await collector.insert('wstack.messages', [{ agent, message_id: 'd', ts, handed_over: ts, text: `to ${agent}` }])
      }
      const bo = as('agent-bo', 'b')
      const tables = ['raw', 'blocks', 'tool_calls', 'tool_starts', 'tool_results', 'prompts', 'events', 'messages', 'responses', 'tools', 'missing_programs', 'nix_packages', 'turns', 'answers']
      const agents = (store: Clickhouse, from: string) => store.rows<{ agent: string }>(`SELECT DISTINCT agent FROM ${from} ORDER BY agent`)
      for (const t of tables) {
        expect([t, await agents(bo, t)]).toEqual([t, [{ agent: 'bo' }]])
        expect([t, await agents(as('reader', 'r'), t)]).toEqual([t, [{ agent: 'ada' }, { agent: 'bo' }]])
        expect(await bo.run(`SELECT * FROM ${t}`)).not.toContain('ada')
        expect(await bo.rows(`SELECT count() AS n FROM ${t} WHERE agent = 'ada'`)).toEqual([{ n: 0 }])
      }
      // nor around the filters: another table function, an error that says a value, or what the store keeps about itself
      expect(await bo.run(`SELECT * FROM merge('wstack', '^raw$')`).catch(String)).not.toContain('ada')
      expect(await bo.run(`SELECT throwIf(line = 'ada raw', 'seen') FROM raw PREWHERE throwIf(line = 'ada raw', 'seen') = 0`)).not.toContain('seen')
      for (const denied of [
        'SELECT * FROM decisions',
        'SELECT * FROM meta',
        'SELECT * FROM system.processes',
        'SELECT * FROM system.parts',
        "SELECT * FROM remote('127.0.0.1', 'wstack', 'raw', 'reader', 'r')",
        "SELECT * FROM file('../data/x', 'LineAsString')",
        "INSERT INTO raw (agent, line) VALUES ('bo', 'x')",
        'ALTER TABLE raw DELETE WHERE 1',
        'CREATE VIEW mine AS SELECT * FROM raw',
        'CREATE TEMPORARY TABLE t AS SELECT * FROM raw',
        'EXECUTE AS reader SELECT * FROM raw',
      ]) {
        const refused = await bo.run(denied).then(() => 'let in', String)
        expect([denied, refused]).toEqual([denied, expect.stringMatching(/ACCESS_DENIED|READONLY|NOT_ENOUGH|SYNTAX_ERROR|privileges|readonly/i)])
      }
      // wstack-logs in the agent's pod, as the chart sets it up
      const wstackLogs = async (...args: string[]) => {
        const { WSTACK_LOGS_STORE_PASSWORD: _, ...rest } = process.env
        const run = Bun.spawn(['bun', join(chart, '..', 'parts/desk/logs-query.ts'), ...args], { env: { ...rest, WSTACK_LOGS_STORE: `http://127.0.0.1:${port}`, WSTACK_AGENT_ID: 'bo', WSTACK_LOGS_TOKEN: 'b' }, stderr: 'pipe' })
        return [await new Response(run.stdout).text(), await new Response(run.stderr).text(), await run.exited]
      }
      expect(await wstackLogs('--json', 'SELECT text FROM prompts')).toEqual(['{"text":"bo was asked"}\n', '', 0])
      expect((await wstackLogs())[0]).toContain('prompts')
      expect(await wstackLogs('report')).toEqual(['', expect.stringContaining("needs everyone's logs"), 1])
      // one agent's token is no other's
      expect(await as('agent-ada', 'b').run('SELECT 1').catch(String)).toContain('AUTHENTICATION_FAILED')
    } finally {
      server.kill('SIGKILL')
      await server.exited
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)

  test('a reader has to be an agent', () => {
    expect(() => render({ logs: { enabled: true, readers: ['eve'] } })).toThrow('there is no agent eve')
  })
})
