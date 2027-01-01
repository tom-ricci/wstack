import { describe, expect, test } from 'bun:test'
import { PermissionFlagsBits } from 'discord.js'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// renders the Helm chart and checks what it makes. Needs helm on PATH; skipped without it.
const helm = Bun.which('helm') !== null
const chart = join(import.meta.dir, '..')

test('the chart accepts the permission names in this version of discord.js', () => {
  const schema = JSON.parse(readFileSync(join(chart, 'values.schema.json'), 'utf8'))
  expect(schema.definitions.permissionName.enum.sort()).toEqual(Object.keys(PermissionFlagsBits).sort())
})

type Obj = { kind: string; metadata: { name: string; namespace?: string }; data?: Record<string, string>; spec?: any; rules?: any[] }

function render(values: object, namespace = 'crew'): Obj[] {
  const file = join(mkdtempSync(join(tmpdir(), 'chart-')), 'values.json')
  writeFileSync(file, JSON.stringify(values))
  const result = Bun.spawnSync(['helm', 'template', namespace, chart, '-n', namespace, '-f', file], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  const docs = Bun.YAML.parse(result.stdout.toString()) as Obj[] | Obj
  return (Array.isArray(docs) ? docs : [docs]).filter(Boolean)
}

const find = (docs: Obj[], kind: string, name: string) => {
  const found = docs.find(d => d.kind === kind && d.metadata.name === name)
  if (!found) throw new Error(`no ${kind}/${name}`)
  return found
}
const container = (d: Obj) => d.spec.template.spec.containers[0]

const team = {
  // images built and loaded by hand, as wstack-<part>:latest (the default is the release's on ghcr.io)
  images: { registry: '', tag: 'latest' },
  image: 'registry.example/wstack-agent:1.2.3',
  admins: ['1'],
  servers: ['900'],
  timing: { handoffAt: 0.8 },
  features: { handoff: true },
  agents: [
    { id: 'ada', name: 'Ada', botId: '101', instructions: 'You are Ada.', remoteControl: 'Ada RC' },
    { id: 'bo', name: 'Bo', botId: '102', storage: '20Gi' },
  ],
}

describe.skipIf(!helm)('the Helm chart', () => {
  test('no credentials for agents, a manager that can act only on its agents by name', () => {
    {
      const docs = render(team)
      const ada = find(docs, 'StatefulSet', 'agent-ada')
      expect(ada.spec.template.spec.automountServiceAccountToken).toBe(false)
      expect(container(ada).securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
      const role = find(docs, 'Role', 'manager')
      expect(role.rules![0].resourceNames).toEqual(['agent-ada-0', 'agent-bo-0'])
      // their logs too (for /wstack logs), by name and only to read
      expect(role.rules![1]).toEqual({ apiGroups: [''], resources: ['pods/log'], resourceNames: ['agent-ada-0', 'agent-bo-0'], verbs: ['get'] })
      expect(role.rules![2].resourceNames).toEqual(['agent-ada', 'agent-bo'])
      // the manager knows each agent by its bot's id and by its id in the office
      const config = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
      expect(config.agents[0]).toEqual({ id: '101', name: 'Ada', mailbox: 'ada', pod: 'agent-ada-0', statefulSet: 'agent-ada' })
      expect(find(docs, 'StatefulSet', 'agent-bo').spec.volumeClaimTemplates[0].spec.resources.requests.storage).toBe('20Gi')
      const agents = find(docs, 'NetworkPolicy', 'agents')
      expect(agents.spec.ingress).toEqual([])
    }
  })

  test('the manager holds the bot tokens (the post office) and the agents only a link token', () => {
    const docs = render(team)
    const manager = find(docs, 'Deployment', 'manager')
    const config = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(config.postOffice.mailboxes).toEqual([
      { id: 'ada', config: '/config/mailbox-ada.json', botTokenFile: '/secrets/bots/ada', linkTokenFile: '/secrets/links/ada' },
      { id: 'bo', config: '/config/mailbox-bo.json', botTokenFile: '/secrets/bots/bo', linkTokenFile: '/secrets/links/bo' },
    ])
    const mailbox = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['mailbox-ada.json']!)
    expect(mailbox).toMatchObject({ admins: ['1'], agents: ['102'], servers: ['900'], features: { handoff: true } })
    const sources = manager.spec.template.spec.volumes.find((v: any) => v.name === 'secrets').projected.sources
    expect(sources.map((s: any) => s.secret.name)).toEqual(['agent-ada', 'agent-bo', 'links', 'programs'])
    expect(find(docs, 'PersistentVolumeClaim', 'manager-data').spec.resources.requests.storage).toBe('1Gi')
    // the manager holds every bot token: it runs the slim image, not the agents' one
    expect(container(manager).image).toBe('wstack-manager:latest')

    const ada = container(find(docs, 'StatefulSet', 'agent-ada'))
    expect(ada.envFrom).toEqual([{ secretRef: { name: 'claude-login' } }])
    expect(ada.env.find((e: any) => e.name === 'WSTACK_LINK_TOKEN').valueFrom).toEqual({ secretKeyRef: { name: 'links', key: 'ada' } })
    const own = JSON.parse(find(docs, 'ConfigMap', 'agent-ada').data!['config.json']!)
    expect(own.postOffice).toBe('ws://manager.crew.svc:8765/link')
    // the session side still needs the timing and features (handoffs run there)
    expect(own.features).toEqual({ handoff: true })

    const links = find(docs, 'Secret', 'links')
    expect(Object.keys(links.data!)).toEqual(['ada', 'bo'])
    expect(Buffer.from(links.data!.ada!, 'base64').toString()).toMatch(/^[A-Za-z0-9]{40}$/)
  })

  test('the router holds the Claude login, the manager none; the converter runs alone, reaching nothing', () => {
    const docs = render({ ...team, router: { model: 'haiku' } })
    const config = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(config).toMatchObject({ decide: 'http://router.crew.svc:8766', convert: 'http://converter.crew.svc:8767', adminSocket: '/run/admin/admin.sock' })
    const manager = find(docs, 'Deployment', 'manager').spec.template.spec
    expect(manager.containers.map((c: any) => c.name)).toEqual(['manager'])
    expect(manager.containers[0].envFrom).toEqual([{ secretRef: { name: 'manager-admin', optional: true } }])
    // the manager holds every bot token: never root, nothing to escalate to
    expect(manager.securityContext).toMatchObject({ runAsUser: 65532, runAsNonRoot: true, fsGroup: 65532 })
    expect(manager.containers[0].securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
    expect(manager.volumes.find((v: any) => v.name === 'secrets').projected.defaultMode).toBe(0o440) // 288

    const converter = find(docs, 'Deployment', 'converter').spec.template.spec
    expect(converter.automountServiceAccountToken).toBe(false)
    expect(converter.securityContext).toMatchObject({ runAsUser: 65534, runAsNonRoot: true })
    expect(container(find(docs, 'Deployment', 'converter'))).toMatchObject({
      image: 'wstack-convert:latest',
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
    })
    expect(JSON.parse(find(docs, 'ConfigMap', 'converter').data!['convert.json']!)).toEqual({ port: 8767, host: '0.0.0.0', whisperModel: '/opt/whisper/model.bin' })
    const policy = find(docs, 'NetworkPolicy', 'converter').spec
    expect(policy.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { 'wstack/role': 'manager' } } }], ports: [{ port: 8767 }] }])
    expect(policy.egress).toEqual([])
    expect(policy.policyTypes).toEqual(['Ingress', 'Egress'])

    const router = container(find(docs, 'Deployment', 'router'))
    expect(router.envFrom).toEqual([{ secretRef: { name: 'claude-login' } }])
    expect(router.image).toBe('wstack-router:latest')
    expect(JSON.parse(find(docs, 'ConfigMap', 'router').data!['decide.json']!)).toEqual({ port: 8766, host: '0.0.0.0', model: 'haiku' })
    expect(find(docs, 'NetworkPolicy', 'router').spec.ingress[0].from).toEqual([{ podSelector: { matchLabels: { 'wstack/role': 'manager' } } }])
    // the converter can be left out
    const off = render({ ...team, convert: { enabled: false } })
    expect(JSON.parse(find(off, 'ConfigMap', 'manager').data!['manager.json']!).convert).toBeUndefined()
    expect(off.some(d => d.metadata.name === 'converter')).toBe(false)
  })

  test('every harness setting a real office uses: member roles, the paper-cuts forum, reactions, intents', () => {
    const memberRoles = [{ server: '900', role: '55' }]
    const docs = render({ ...team, channels: ['300'], memberRoles, paperCuts: '400', reactions: { seen: '' }, intents: { members: true } })
    const mailbox = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['mailbox-ada.json']!)
    expect(mailbox).toMatchObject({ memberRoles, paperCuts: '400', channels: ['300', '400'], reactions: { seen: '' }, intents: { members: true } })
    // with no channel list the agents hear every channel of the servers, the forum among them
    const all = JSON.parse(find(render({ ...team, paperCuts: '400' }), 'ConfigMap', 'manager').data!['mailbox-ada.json']!)
    expect(all).toMatchObject({ channels: [], paperCuts: '400' })
  })

  test('an empty team renders, and a bad agent id is refused by the schema', () => {
    expect(() => render({ image: 'x', admins: [], agents: [] }, 'empty')).not.toThrow()
    expect(() => render({ image: 'x', admins: [], agents: [{ id: 'Bad_Id', name: 'x', botId: '1' }] })).toThrow(/does not match pattern/)
  })

  test('the front door: a program pod of its own, with a token, its keys, and one port', () => {
    const docs = render({ ...team, frontDoor: { enabled: true, publicUrl: 'https://door.test', keysSecret: 'door-keys' } })
    const config = JSON.parse(find(docs, 'ConfigMap', 'front-door').data!['front-door.json']!)
    expect(config).toEqual({ port: 8780, host: '0.0.0.0', db: '/data/keys.sqlite', publicUrl: 'https://door.test', client: '/opt/wstack/dist/wstack.mjs', keysFile: ['/config/keys.json', '/keys/keys.json'] })
    const pod = find(docs, 'Deployment', 'front-door').spec.template.spec
    expect(pod.automountServiceAccountToken).toBe(false)
    expect(pod.containers[0].env.find((e: any) => e.name === 'WSTACK_PROGRAM_TOKEN').valueFrom.secretKeyRef).toEqual({ name: 'programs', key: 'front-door' })
    expect(pod.volumes.find((v: any) => v.name === 'keys').secret.secretName).toBe('door-keys')
    // the post office knows its token; the manager serves no door of its own
    const manager = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(manager.frontDoor).toBeUndefined()
    expect(manager.postOffice.programs.map((p: any) => p.name)).toContain('front-door')
    expect(find(docs, 'Secret', 'programs').data!['front-door']).toBeDefined()
    // inside the cluster only, on its own port
    expect(find(docs, 'Service', 'front-door').spec).toMatchObject({ ports: [{ port: 8780 }] })
    expect(find(docs, 'Service', 'front-door').spec.type).toBeUndefined()
    expect(find(docs, 'NetworkPolicy', 'front-door').spec.ingress).toEqual([{ ports: [{ port: 8780 }] }])
    expect(find(docs, 'NetworkPolicy', 'manager').spec.ingress.some((r: any) => r.ports?.some((p: any) => p.port === 8780))).toBe(false)
    // off by default
    expect(render(team).some(d => d.metadata.name === 'front-door')).toBe(false)
  })

  test("web_read: context.dev's key reaches the manager only, with the caps; off without a key", () => {
    const docs = render({ ...team, webRead: { keySecret: 'context-dev', perAgentDaily: 10, blockedHosts: ['example.internal'] } })
    const manager = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(manager.postOffice.web).toEqual({ keyFile: '/secrets/web/key', perAgentDaily: 10, monthly: 1000, concurrency: 2, blockedHosts: ['example.internal'] })
    const sources = find(docs, 'Deployment', 'manager').spec.template.spec.volumes.find((v: any) => v.name === 'secrets').projected.sources
    expect(sources).toContainEqual({ secret: { name: 'context-dev', items: [{ key: 'key', path: 'web/key' }] } })
    // no agent pod mounts it
    for (const id of ['ada', 'bo']) expect(JSON.stringify(find(docs, 'StatefulSet', `agent-${id}`))).not.toContain('context-dev')
    expect(JSON.parse(find(render(team), 'ConfigMap', 'manager').data!['manager.json']!).postOffice.web).toBeUndefined()
  })

  test('the front door served to a VPN: on the node, to its range and the ServiceLB pods only', () => {
    const docs = render({ ...team, frontDoor: { enabled: true, publicUrl: 'http://100.64.0.5:8780', from: ['100.64.0.0/10'] } })
    const service = find(docs, 'Service', 'front-door').spec
    expect(service.type).toBe('LoadBalancer')
    expect(service.loadBalancerSourceRanges).toEqual(['100.64.0.0/10'])
    expect(find(docs, 'NetworkPolicy', 'front-door').spec.ingress).toEqual([
      {
        from: [
          { ipBlock: { cidr: '100.64.0.0/10' } },
          { namespaceSelector: {}, podSelector: { matchLabels: { 'svccontroller.k3s.cattle.io/svcname': 'front-door', 'svccontroller.k3s.cattle.io/svcnamespace': 'crew' } } },
        ],
        ports: [{ port: 8780 }],
      },
    ])
    expect(JSON.parse(find(docs, 'ConfigMap', 'front-door').data!['front-door.json']!).keysFile).toEqual(['/config/keys.json'])
  })

  test('the connector for apps: a port and a Service of its own, off without an address', () => {
    const connected = (connector: object) => render({ ...team, frontDoor: { enabled: true, publicUrl: 'http://100.64.0.5:8780', from: ['100.64.0.0/10'], connector } })
    const docs = connected({ publicUrl: 'https://connect.test' })
    expect(JSON.parse(find(docs, 'ConfigMap', 'front-door').data!['front-door.json']!).connector).toEqual({ port: 8781, publicUrl: 'https://connect.test' })
    expect(find(docs, 'Deployment', 'front-door').spec.template.spec.containers[0].ports).toEqual([{ containerPort: 8780 }, { containerPort: 8781 }])
    const service = find(docs, 'Service', 'front-door-connector').spec
    expect(service.ports).toEqual([{ port: 8781 }])
    expect(service.type).toBeUndefined()
    expect(service.selector).toEqual(find(docs, 'Service', 'front-door').spec.selector)
    // the door's own port stays where it was: the VPN only, and not through the connector's Service
    expect(find(docs, 'Service', 'front-door').spec.ports).toEqual([{ port: 8780 }])
    const ingress = find(docs, 'NetworkPolicy', 'front-door').spec.ingress
    expect(ingress[0]).toMatchObject({ from: [{ ipBlock: { cidr: '100.64.0.0/10' } }, {}], ports: [{ port: 8780 }] })
    expect(ingress.slice(1)).toEqual([{ ports: [{ port: 8781 }] }])

    const off = connected({ publicUrl: '' })
    expect(JSON.parse(find(off, 'ConfigMap', 'front-door').data!['front-door.json']!).connector).toBeUndefined()
    expect(off.some(d => d.metadata.name === 'front-door-connector')).toBe(false)
    expect(find(off, 'NetworkPolicy', 'front-door').spec.ingress).toHaveLength(1)
    for (const publicUrl of ['http://connect.test', 'https://connect.test/mcp']) expect(() => connected({ publicUrl })).toThrow()
  })

  test('the connector behind Cloudflare Access: what checks its tokens, and the way to its signing keys', () => {
    const publicUrl = 'https://connect.test'
    const access = { team: 'example.cloudflareaccess.com', audience: 'ab'.repeat(32) }
    const connected = (connector: object, enabled = true) => render({ ...team, frontDoor: { enabled, publicUrl: 'https://door.test', connector } })
    const allowed = (docs: any[]) => find(docs, 'ConfigMap', 'egress-proxy').data!['allow']!.trim().split('\n').map((l: string) => l.trim())
    const atProxy = (docs: any[]) => find(docs, 'NetworkPolicy', 'egress-proxy').spec.ingress[0].from.map((f: any) => f.podSelector.matchLabels)
    const door = { 'wstack/role': 'program', 'wstack/agent': 'front-door' }

    const docs = connected({ publicUrl, access })
    expect(JSON.parse(find(docs, 'ConfigMap', 'front-door').data!['front-door.json']!).connector.access).toEqual({ ...access, proxy: 'http://egress-proxy.crew.svc:3128' })
    expect(allowed(docs)).toEqual(['^api\\.anthropic\\.com:443$', '^example\\.cloudflareaccess\\.com:443$'])
    expect(atProxy(docs)).toEqual([{ 'wstack/egress': 'anthropic' }, door])
    const out = find(docs, 'NetworkPolicy', 'front-door-access').spec
    expect(out.podSelector.matchLabels).toEqual(door)
    expect(find(docs, 'Deployment', 'front-door').spec.template.metadata.labels).toMatchObject(door)
    expect(out.egress).toEqual([{ to: [{ podSelector: { matchLabels: { 'wstack/role': 'egress-proxy' } } }], ports: [{ port: 3128 }] }])

    // without it, or without a connector for it, the door has no way out and the proxy lets through nothing more
    for (const off of [connected({ publicUrl }), connected({ publicUrl: '', access }), connected({ publicUrl, access }, false)]) {
      expect(allowed(off)).toEqual(['^api\\.anthropic\\.com:443$'])
      expect(atProxy(off)).toEqual([{ 'wstack/egress': 'anthropic' }])
      expect(off.some(d => d.metadata.name === 'front-door-access')).toBe(false)
    }
    // half of it would check nobody
    expect(() => connected({ publicUrl, access: { team: access.team } })).toThrow(/team and audience/)
    expect(() => connected({ publicUrl, access: { audience: access.audience } })).toThrow(/team and audience/)
    expect(() => connected({ publicUrl, access: { ...access, team: 'example.com' } })).toThrow()
  })

  test("the front door's keys from the values: by hash, and a change doesn't restart it", () => {
    const door = (keys?: object) => render({ ...team, frontDoor: { enabled: true, publicUrl: 'https://door.test', ...(keys ? { keys } : {}) } })
    const hash = 'ab'.repeat(32)
    const [without, one] = [door(), door({ 'laptop claude': hash })]
    expect(JSON.parse(find(without, 'ConfigMap', 'front-door').data!['keys.json']!)).toEqual([])
    expect(JSON.parse(find(one, 'ConfigMap', 'front-door').data!['keys.json']!)).toEqual([{ name: 'laptop claude', hash }])
    expect(find(one, 'Deployment', 'front-door').spec).toEqual(find(without, 'Deployment', 'front-door').spec)
    // a computer's says it is one
    const computer = render({ ...team, frontDoor: { enabled: true, computers: { maple: hash } } })
    expect(JSON.parse(find(computer, 'ConfigMap', 'front-door').data!['keys.json']!)).toEqual([{ name: 'maple', hash, kind: 'computer' }])
    // the key itself has no place there
    expect(() => door({ laptop: `sbk_${'a'.repeat(40)}` })).toThrow()
  })

  test("the manager's bot: its own token, the team's admins and servers", () => {
    {
      const docs = render({ ...team, bot: { enabled: true, opsChannel: '777', announcements: '778' } })
      const config = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
      expect(config.bot).toEqual({ tokenFile: '/secrets/bot/token', admins: ['1'], servers: ['900'], opsChannel: '777', announcements: '778' })
      const sources = find(docs, 'Deployment', 'manager').spec.template.spec.volumes.find((v: any) => v.name === 'secrets').projected.sources
      expect(sources[0].secret).toEqual({ name: 'manager-bot', items: [{ key: 'DISCORD_BOT_TOKEN', path: 'bot/token' }] })
      expect(sources.length).toBe(5)
    }
    expect(JSON.parse(find(render(team), 'ConfigMap', 'manager').data!['manager.json']!).bot).toBeUndefined()
  })

  test("setting up the agents' bots: off unless asked, then the role, server and permissions", () => {
    expect(JSON.parse(find(render(team), 'ConfigMap', 'manager').data!['manager.json']!).botSetup).toBeUndefined()
    {
      const docs = render({ ...team, botSetup: { enabled: true } })
      expect(JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!).botSetup).toEqual({ permissions: '309237763136' })
    }
    const docs = render({ ...team, botSetup: { enabled: true, role: '55', server: '900', permissions: '8' } })
    expect(JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!).botSetup).toEqual({ role: '55', server: '900', permissions: '8' })
  })

  test('the server layout goes to the manager only when enabled, preserving omitted and empty fields', () => {
    const bot = { enabled: true, opsChannel: '777' }
    const config = (values: object) => JSON.parse(find(render({ ...team, bot, ...values }), 'ConfigMap', 'manager').data!['manager.json']!)
    const layout = {
      roles: [{ name: 'agents', color: '#5865f2', hoist: false, permissions: [] }],
      categories: [
        {
          name: 'office',
          permissions: [{ role: '@everyone', deny: ['ViewChannel'] }, { role: 'agents', allow: ['ViewChannel', 'SendMessages'] }],
          channels: [{ name: 'tasks', type: 'forum', tags: ['Ready', 'Done'] }],
        },
      ],
      channels: [{ name: 'general', type: 'text', topic: '', permissions: [] }],
    }
    expect(config({ serverLayout: layout }).serverLayout).toBeUndefined()
    expect(config({ serverLayout: { ...layout, enabled: true } }).serverLayout).toEqual({ ...layout, server: '' })
    expect(config({ servers: [], serverLayout: { enabled: true, server: '901' } }).serverLayout).toEqual({
      server: '901', roles: [], categories: [], channels: [],
    })
  })

  test('the server layout needs a bot, an ops channel and a target server', () => {
    const on = { ...team, serverLayout: { enabled: true } }
    expect(() => render(on)).toThrow(/bot\.enabled/)
    expect(() => render({ ...on, bot: { enabled: true } })).toThrow(/bot\.opsChannel/)
    expect(() => render({ ...on, servers: [], bot: { enabled: true, opsChannel: '777' } })).toThrow(/serverLayout\.server/)
  })

  test('the schema checks role permissions, overwrites, channel types and forum tags', () => {
    const check = (serverLayout: object) => () => render({ ...team, serverLayout })
    expect(check({ roles: [{ name: 'agents', permissions: [1] }] })).toThrow(/permissions/)
    expect(check({ roles: [{ name: 'agents', permissions: ['Wrong'] }] })).toThrow(/permissions/)
    expect(check({ categories: [{ name: 'office', permissions: [{ role: '@everyone', deny: ['Wrong'] }] }] })).toThrow(/deny/)
    expect(check({ channels: [{ name: 'general', type: 'voice' }] })).toThrow(/type/)
    expect(check({ channels: [{ name: 'general', type: 'text', tags: ['Ready'] }] })).toThrow(/tags/)
    expect(check({ channels: [{ name: 'tasks', type: 'forum', tags: ['Ready', 'Ready'] }] })).toThrow(/tags/)
  })

  test('patch notes and shutdowns: the notes go to the post office, and an agent being stopped gets its grace period', () => {
    const notes = [{ n: 6, text: 'Verity has the GPU now.' }]
    const docs = render({ ...team, patchNotes: notes, shutdownSeconds: 900 })
    const config = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(config.postOffice.patchNotes).toEqual(notes)
    expect(config.version).toBeTruthy()
    const pod = find(docs, 'StatefulSet', 'agent-ada').spec.template.spec
    expect(pod.terminationGracePeriodSeconds).toBe(900)
    expect(pod.containers[0].env).toContainEqual({ name: 'WSTACK_SHUTDOWN_SECONDS', value: '900' })
    expect(find(render(team), 'StatefulSet', 'agent-ada').spec.template.spec.terminationGracePeriodSeconds).toBe(1260)
  })

  test('programs: each its own Deployment with its own token, reaching only the manager', () => {
    const schedule = [{ agent: 'ada', at: '07:00', tz: 'America/New_York', days: ['mon'], text: 'Run the morning brief.' }]
    const docs = render({ ...team, agents: [{ ...team.agents[0], idleNudge: 20 }, team.agents[1]], programs: { idleNudge: { idle: 45 }, schedule } })
    // one nudger for the team; an agent's own idle time rides along
    expect(container(find(docs, 'Deployment', 'idle-nudge')).command.slice(2)).toEqual(['--idle', '45', '--max-gap', '240', '--idle-for', 'ada=20'])
    for (const name of ['idle-nudge', 'schedule']) expect(container(find(docs, 'Deployment', name)).image).toBe('wstack-program:latest')
    const config = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!)
    expect(config.postOffice.programs).toEqual([
      { name: 'idle-nudge', tokenFile: '/secrets/programs/idle-nudge' },
      { name: 'schedule', tokenFile: '/secrets/programs/schedule' },
    ])
    expect(Object.keys(find(docs, 'Secret', 'programs').data!)).toEqual(['idle-nudge', 'schedule'])
    const nudge = container(find(docs, 'Deployment', 'idle-nudge'))
    expect(nudge.env).toEqual([
      { name: 'WSTACK_POST_OFFICE', value: 'http://manager.crew.svc:8765' },
      { name: 'WSTACK_PROGRAM_TOKEN', valueFrom: { secretKeyRef: { name: 'programs', key: 'idle-nudge' } } },
    ])
    expect(JSON.parse(find(docs, 'ConfigMap', 'schedule').data!['schedule.json']!)).toEqual(schedule)
    expect(find(docs, 'NetworkPolicy', 'programs').spec.egress[0].to[0].podSelector.matchLabels).toEqual({ 'wstack/role': 'manager' })
    // the idle nudge is always on; the schedule only when it has entries
    expect(render(team).some(d => d.metadata.name === 'schedule')).toBe(false)
    expect(render({ ...team, agents: [] }).some(d => d.metadata.name === 'programs')).toBe(false)
    expect(() => render({ ...team, programs: { schedule: [{ agent: 'a', at: '7am', text: 'x' }] } })).toThrow(/does not match pattern/)
  })

  test("what an agent moving in from another setup needs: its own image, env, policy, home, volumes and ports", () => {
    const docs = render({
      ...team,
      env: { CLAUDE_CODE_EFFORT_LEVEL: 'high', ANTHROPIC_MODEL: 'opus' },
      policy: 'You are on the team.',
      volumes: [{ name: 'data', hostPath: { path: '/srv/data' } }],
      volumeMounts: [{ name: 'data', mountPath: '/data' }],
      agents: [
        {
          ...team.agents[0],
          image: 'wstack-agent:ada',
          env: { ANTHROPIC_MODEL: 'sonnet' },
          policy: 'You are Ada.',
          home: { hostPath: '/srv/agents/ada' },
          volumes: [{ name: 'docker', hostPath: { path: '/srv/agents/ada-docker/socket' } }],
          volumeMounts: [{ name: 'docker', mountPath: '/run/docker' }],
          ports: [{ port: 25600, from: ['100.64.0.0/10'] }],
        },
        team.agents[1],
      ],
    })
    const set = find(docs, 'StatefulSet', 'agent-ada')
    const c = container(set)
    expect(c.image).toBe('wstack-agent:ada')
    const env = Object.fromEntries(c.env.filter((e: any) => 'value' in e).map((e: any) => [e.name, e.value]))
    expect(env).toMatchObject({ ANTHROPIC_MODEL: 'sonnet', CLAUDE_CODE_EFFORT_LEVEL: 'high' })
    expect(c.ports).toEqual([{ containerPort: 25600, protocol: 'TCP' }])
    expect(find(docs, 'Service', 'agent-ada-25600').spec.loadBalancerSourceRanges).toEqual(['100.64.0.0/10'])
    expect(c.volumeMounts).toContainEqual({ name: 'config', mountPath: '/etc/claude-code/CLAUDE.md', subPath: 'policy.md', readOnly: true })
    expect(c.volumeMounts).toContainEqual({ name: 'data', mountPath: '/data' })
    expect(c.volumeMounts).toContainEqual({ name: 'docker', mountPath: '/run/docker' })
    expect(set.spec.template.spec.volumes).toContainEqual({ name: 'home', hostPath: { path: '/srv/agents/ada', type: 'Directory' } })
    expect(set.spec.volumeClaimTemplates).toBeUndefined()
    // the policy comes after the introduction (agent.test.ts)
    expect(find(docs, 'ConfigMap', 'agent-ada').data!['policy.md']).toEndWith('\n\nYou are Ada.')
    // the other agent: the team's image, policy and env, and a volume of its own
    const bo = find(docs, 'StatefulSet', 'agent-bo')
    expect(container(bo).image).toBe(team.image)
    expect(find(docs, 'ConfigMap', 'agent-bo').data!['policy.md']).toEndWith('\n\nYou are on the team.')
    expect(bo.spec.volumeClaimTemplates[0].metadata.name).toBe('home')
  })
})
