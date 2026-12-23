import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// how the agents sit on the machine: devices, docker, network, served ports, resources. Renders the
// chart with helm; skipped without it.
const helm = Bun.which('helm') !== null
const chart = join(import.meta.dir, '..')

type Obj = { kind: string; metadata: { name: string; labels?: Record<string, string> }; data?: Record<string, string>; spec?: any; value?: number; preemptionPolicy?: string }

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
const has = (docs: Obj[], kind: string, name: string) => docs.some(d => d.kind === kind && d.metadata.name === name)
const pod = (docs: Obj[], id: string) => find(docs, 'StatefulSet', `agent-${id}`).spec.template.spec
const agentContainer = (docs: Obj[], id: string) => pod(docs, id).containers.find((c: any) => c.name === 'agent')
const env = (c: any) => Object.fromEntries((c.env ?? []).filter((e: any) => 'value' in e).map((e: any) => [e.name, e.value]))

const office = {
  // images built and loaded by hand, as wstack-<part>:latest (the default is the release's on ghcr.io)
  images: { registry: '', tag: 'latest' },
  image: 'wstack-agent:1',
  admins: ['1'],
  agents: [
    { id: 'ada', name: 'Ada', botId: '101' },
    { id: 'bo', name: 'Bo', botId: '102' },
  ],
}
const withAgents = (ada: object, bo: object = {}, rest: object = {}) => ({
  ...office,
  ...rest,
  agents: [{ ...office.agents[0], ...ada }, { ...office.agents[1], ...bo }],
})

describe.skipIf(!helm)('how the agents sit on the machine', () => {
  test('devices: none by default; kvm and a GPU slice by office default or per agent, key by key', () => {
    const plain = render(office)
    expect(has(plain, 'DaemonSet', 'kvm-device-plugin')).toBe(false)
    expect(has(plain, 'DaemonSet', 'gpu-device-plugin')).toBe(false)
    expect(agentContainer(plain, 'ada').resources).toEqual({ requests: { cpu: '10m', memory: '64Mi' } })
    expect(pod(plain, 'ada').runtimeClassName).toBeUndefined()

    // kvm for the office, but not for ada; a GPU for ada only
    const docs = render(withAgents({ devices: { kvm: false, gpu: true } }, {}, { devices: { kvm: true } }))
    expect(agentContainer(docs, 'ada').resources.limits).toEqual({ 'nvidia.com/gpu': 1 })
    expect(agentContainer(docs, 'bo').resources.limits).toEqual({ 'devic.es/kvm': 1 })
    expect(pod(docs, 'ada').runtimeClassName).toBe('nvidia')
    expect(pod(docs, 'bo').runtimeClassName).toBeUndefined()
    expect(env(agentContainer(docs, 'ada')).NVIDIA_DRIVER_CAPABILITIES).toBe('all')

    const kvm = find(docs, 'DaemonSet', 'kvm-device-plugin').spec.template.spec
    expect(JSON.parse(kvm.containers[0].args[1])).toEqual({ name: 'kvm', groups: [{ count: 32, paths: [{ path: '/dev/kvm' }] }] })
    expect(kvm.priorityClassName).toBe('wstack-essential')
    const gpu = find(docs, 'DaemonSet', 'gpu-device-plugin').spec.template.spec
    expect(gpu.runtimeClassName).toBe('nvidia')
    expect(gpu.containers[0].image).toStartWith('nvcr.io/nvidia/k8s-device-plugin:v0.20.2@sha256:')
    expect(Bun.YAML.parse(find(docs, 'ConfigMap', 'gpu-device-plugin').data!['config.yaml']!)).toEqual({
      version: 'v1',
      flags: { migStrategy: 'none' },
      sharing: { timeSlicing: { resources: [{ name: 'nvidia.com/gpu', replicas: 4 }] } },
    })

    // a cluster with its own plugins: the agents still ask for the devices
    const own = render(withAgents({ devices: { gpu: true } }, {}, { devicePlugins: { gpu: { install: false, runtimeClassName: '' }, kvm: { install: false } }, devices: { kvm: true } }))
    expect(has(own, 'DaemonSet', 'gpu-device-plugin')).toBe(false)
    expect(has(own, 'DaemonSet', 'kvm-device-plugin')).toBe(false)
    expect(agentContainer(own, 'ada').resources.limits).toEqual({ 'devic.es/kvm': 1, 'nvidia.com/gpu': 1 })
    expect(pod(own, 'ada').runtimeClassName).toBeUndefined()
    // an agent's own NVIDIA_DRIVER_CAPABILITIES wins
    const mine = render(withAgents({ devices: { gpu: true }, env: { NVIDIA_DRIVER_CAPABILITIES: 'compute' } }))
    expect(agentContainer(mine, 'ada').env.filter((e: any) => e.name === 'NVIDIA_DRIVER_CAPABILITIES')).toEqual([{ name: 'NVIDIA_DRIVER_CAPABILITIES', value: 'compute' }])
  })

  test('docker: a daemon beside the agent, root only in a user namespace of its pod\'s own', () => {
    const plain = render(office)
    expect(pod(plain, 'ada').hostUsers).toBeUndefined()
    expect(pod(plain, 'ada').containers.map((c: any) => c.name)).toEqual(['agent'])
    expect(has(plain, 'ConfigMap', 'docker-runc')).toBe(false)

    // on for the office, off for bo
    const docs = render(withAgents({}, { docker: false }, { docker: true }))
    const ada = pod(docs, 'ada')
    expect(ada.hostUsers).toBe(false)
    expect(pod(docs, 'bo').hostUsers).toBeUndefined()
    expect(pod(docs, 'bo').containers.length).toBe(1)
    const docker = ada.containers.find((c: any) => c.name === 'docker')
    expect(docker.image).toMatch(/^docker\.io\/library\/docker:[0-9.]+-dind@sha256:[0-9a-f]{64}$/)
    // no TCP port: only the socket, and it belongs to the agent's group
    // dockerd itself, not the image's entrypoint (which wants a cgroup of its own), as the pod's root
    expect(docker.command).toEqual(['dockerd', '--host=unix:///socket/docker.sock', '--group=1500'])
    expect(docker.args).toBeUndefined()
    expect(docker.securityContext).toEqual({ privileged: true, runAsUser: 0, runAsGroup: 0, runAsNonRoot: false })
    expect(docker.volumeMounts).toContainEqual({ name: 'docker-data', mountPath: '/var/lib/docker' })
    // its runc, which leaves out each container's cgroup, comes first on its PATH
    expect(docker.volumeMounts).toContainEqual({ name: 'docker-runc', mountPath: '/opt/wstack-docker', readOnly: true })
    expect(env(docker).PATH!.split(':')[0]).toBe('/opt/wstack-docker')
    expect(ada.volumes).toContainEqual({ name: 'docker-runc', configMap: { name: 'docker-runc', defaultMode: 0o755 } })
    expect(find(docs, 'ConfigMap', 'docker-runc').data!.runc).toContain('exec /usr/local/bin/runc "$@"')
    expect(docker.volumeMounts).toContainEqual({ name: 'docker-socket', mountPath: '/socket' })
    expect(docker.volumeMounts).toContainEqual({ name: 'home', mountPath: '/home/claude' })
    const agent = agentContainer(docs, 'ada')
    expect(env(agent).DOCKER_HOST).toBe('unix:///run/docker/docker.sock')
    expect(agent.volumeMounts).toContainEqual({ name: 'docker-socket', mountPath: '/run/docker' })
    // the agent container itself stays as locked down as ever
    expect(agent.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
    expect(ada.volumes).toContainEqual({ name: 'docker-socket', emptyDir: {} })
    expect(env(agentContainer(docs, 'bo')).DOCKER_HOST).toBeUndefined()
  })

  test('desktop: a sidecar as locked down as the agent, found on localhost and by its sockets', () => {
    const plain = render(office)
    expect(pod(plain, 'ada').shareProcessNamespace).toBeUndefined()
    expect(env(agentContainer(plain, 'ada')).WAYLAND_DISPLAY).toBeUndefined()

    // on for the office, off for bo
    const docs = render(withAgents({}, { desktop: false }, { desktop: { enabled: true, resources: { memory: '3Gi' } } }))
    expect(pod(docs, 'bo').containers.map((c: any) => c.name)).toEqual(['agent'])
    expect(pod(docs, 'bo').shareProcessNamespace).toBeUndefined()
    const ada = pod(docs, 'ada')
    // agent-desktop reads who an app is from its process id
    expect(ada.shareProcessNamespace).toBe(true)
    const desktop = ada.containers.find((c: any) => c.name === 'desktop')
    expect(desktop.image).toBe('wstack-desktop:latest')
    expect(desktop.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
    expect(desktop.resources).toEqual({ requests: { cpu: '10m', memory: '64Mi' }, limits: { memory: '3Gi' } })
    expect(env(desktop)).toEqual({ WSTACK_DESKTOP_RESOLUTION: '1280x720', WSTACK_DESKTOP_PORT: '8792', WSTACK_DESKTOP_CDP_PORT: '9333' })
    // the browser's profile is in the agent's home
    expect(desktop.volumeMounts).toContainEqual({ name: 'home', mountPath: '/home/claude' })
    expect(desktop.volumeMounts).toContainEqual({ name: 'desktop', mountPath: '/run/desktop' })
    expect(ada.volumes).toContainEqual({ name: 'desktop-shm', emptyDir: { medium: 'Memory', sizeLimit: '512Mi' } })
    const agent = agentContainer(docs, 'ada')
    expect(agent.volumeMounts).toContainEqual({ name: 'desktop', mountPath: '/run/desktop' })
    expect(env(agent)).toMatchObject({
      XDG_RUNTIME_DIR: '/run/desktop/session',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/desktop/session/bus',
      WAYLAND_DISPLAY: 'wayland-1',
      AGENT_BROWSER_CONFIG: '/run/desktop/agent-browser.json',
      SCREEN_RELAY_URL: 'http://127.0.0.1:8792',
    })
    // only an agent that has one is told about it
    const told = (id: string) => find(docs, 'ConfigMap', `agent-${id}`).data!['policy.md']
    expect(told('ada')).toContain('agent-browser')
    expect(told('bo')).not.toContain('agent-browser')

    // an agent's own, key by key, or just true
    const own = render(withAgents({ desktop: { enabled: true, resolution: '1600x900', resources: { cpu: '2' } } }, { desktop: true }, { desktop: { resources: { memory: '3Gi' } } }))
    const sidecar = (id: string) => pod(own, id).containers.find((c: any) => c.name === 'desktop')
    expect(env(sidecar('ada')).WSTACK_DESKTOP_RESOLUTION).toBe('1600x900')
    expect(sidecar('ada').resources.limits).toEqual({ cpu: '2', memory: '3Gi' })
    expect(env(sidecar('bo')).WSTACK_DESKTOP_RESOLUTION).toBe('1280x720')
    // sway and the encoder want an even size
    expect(() => render(withAgents({ desktop: { enabled: true, resolution: '1281x720' } }))).toThrow()
  })

  test('desktop.publicUrl: a Service to point a tunnel at, screen-relay behind its token, and the way in', () => {
    const bot = { bot: { enabled: true } }
    const publicUrl = 'https://desktop-{id}.example.com'
    const docs = render(withAgents({ desktop: true }, {}, { ...bot, desktop: { publicUrl } }))
    expect(find(docs, 'Service', 'desktop-ada').spec).toMatchObject({ selector: { 'wstack/role': 'agent', 'wstack/agent': 'ada' }, ports: [{ port: 8792 }] })
    expect(find(docs, 'NetworkPolicy', 'desktop-ada').spec).toMatchObject({
      podSelector: { matchLabels: { 'wstack/role': 'agent', 'wstack/agent': 'ada' } },
      policyTypes: ['Ingress'],
      ingress: [{ ports: [{ port: 8792 }] }],
    })
    // only an agent with a desktop has one
    expect(docs.filter(d => d.metadata?.name === 'desktop-bo')).toEqual([])
    expect(env(pod(docs, 'ada').containers.find((c: any) => c.name === 'desktop')).WSTACK_DESKTOP_URL).toBe('https://desktop-ada.example.com')
    expect(env(agentContainer(docs, 'ada'))).toMatchObject({ WSTACK_DESKTOP_URL: 'https://desktop-ada.example.com', SCREEN_RELAY_TOKEN_FILE: '/run/desktop/state/screen-relay/default/token' })
    expect(env(agentContainer(docs, 'bo')).WSTACK_DESKTOP_URL).toBeUndefined()
    const manager = (d: any[]) => JSON.parse(find(d, 'ConfigMap', 'manager').data!['manager.json']!).postOffice.desktops
    expect(manager(docs)).toEqual({ agents: ['ada'], open: true })
    const told = (d: any[]) => find(d, 'ConfigMap', 'agent-ada').data!['policy.md']!
    expect(told(docs)).toContain('call `desktop_help`')
    expect(told(docs)).toContain('call `desktop_confirm`')

    // without it nobody gets in, and nothing listens outside the pod
    const shut = render(withAgents({ desktop: true }, {}, bot))
    expect(shut.filter(d => d.metadata?.name === 'desktop-ada')).toEqual([])
    expect(env(pod(shut, 'ada').containers.find((c: any) => c.name === 'desktop')).WSTACK_DESKTOP_URL).toBeUndefined()
    expect(manager(shut)).toEqual({ agents: ['ada'], open: false })
    expect(told(shut)).not.toContain('desktop_help')
    expect(told(shut)).toContain('call `desktop_confirm`')
    // and without the office bot there are no cards
    expect(told(render(withAgents({ desktop: true })))).not.toContain('desktop_confirm')
    // each agent needs a name of its own, over https
    for (const bad of ['https://desktop.example.com', 'http://desktop-{id}.example.com', 'https://desktop-{id}.example.com/x']) {
      expect(() => render(withAgents({}, {}, { desktop: { publicUrl: bad } }))).toThrow()
    }
  })

  test("docker's runc takes the cgroup path out of a container's config, whichever form the bundle comes in", () => {
    const docs = render(withAgents({ docker: true }))
    const dir = mkdtempSync(join(tmpdir(), 'docker-runc-'))
    // the image's runc, a stand-in that writes down what it was given
    const script = find(docs, 'ConfigMap', 'docker-runc').data!.runc!.replace('/usr/local/bin/runc', join(dir, 'real-runc'))
    writeFileSync(join(dir, 'runc'), script)
    writeFileSync(join(dir, 'real-runc'), `#!/bin/sh\necho "$@" > ${join(dir, 'ran')}\n`)
    for (const f of ['runc', 'real-runc']) chmodSync(join(dir, f), 0o755)
    const configs = [
      '{"linux":{"resources":{},"cgroupsPath":"/docker/abc","namespaces":[]}}',
      // the last field, with no comma after it
      '{"linux":{"namespaces":[],"cgroupsPath":"docker:buildkit:abc"}}',
    ]
    for (const [i, config] of configs.entries()) {
      for (const form of [['--bundle', dir], [`--bundle=${dir}`]]) {
        writeFileSync(join(dir, 'config.json'), config)
        const r = Bun.spawnSync(['sh', join(dir, 'runc'), '--root', '/run/x', 'create', ...form, `c${i}`])
        expect(r.exitCode).toBe(0)
        expect(readFileSync(join(dir, 'config.json'), 'utf8')).not.toContain('cgroupsPath')
        expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).linux.namespaces).toEqual([])
        expect(readFileSync(join(dir, 'ran'), 'utf8').trim()).toBe(['--root', '/run/x', 'create', ...form, `c${i}`].join(' '))
      }
    }
    // anything without a bundle goes through untouched
    expect(Bun.spawnSync(['sh', join(dir, 'runc'), '--version']).exitCode).toBe(0)
    expect(readFileSync(join(dir, 'ran'), 'utf8').trim()).toBe('--version')
  })

  test('network: labels from the settings, key by key; the LAN blocked but not CGNAT; coworkers both ways', () => {
    const docs = render(withAgents({ network: { lan: true } }, { network: { coworkers: false } }))
    const labels = (id: string) => find(docs, 'StatefulSet', `agent-${id}`).spec.template.metadata.labels
    expect(labels('ada')).toMatchObject({ 'wstack/coworkers': 'true', 'wstack/lan': 'true' })
    expect(labels('bo')).toMatchObject({ 'wstack/coworkers': 'false', 'wstack/lan': 'false' })
    // the selector stays what it was, so changing a setting never needs a new StatefulSet
    expect(find(docs, 'StatefulSet', 'agent-ada').spec.selector.matchLabels).toEqual({ 'app.kubernetes.io/part-of': 'wstack', 'wstack/role': 'agent', 'wstack/agent': 'ada' })

    const base = find(docs, 'NetworkPolicy', 'agents').spec
    expect(base.ingress).toEqual([])
    expect(base.egress[0]).toEqual({ to: [{ podSelector: { matchLabels: { 'wstack/role': 'manager' } } }], ports: [{ port: 8765 }] })
    const internet = find(docs, 'NetworkPolicy', 'agents-internet').spec
    expect(internet.podSelector.matchLabels).toEqual({ 'wstack/role': 'agent', 'wstack/lan': 'false' })
    expect(internet.egress).toEqual([{ to: [{ ipBlock: { cidr: '0.0.0.0/0', except: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] } }] }])
    expect(JSON.stringify(internet)).not.toContain('100.64')
    expect(find(docs, 'NetworkPolicy', 'agents-lan').spec.egress).toEqual([{ to: [{ ipBlock: { cidr: '0.0.0.0/0' } }] }])
    const coworkers = find(docs, 'NetworkPolicy', 'agents-coworkers').spec
    const peers = [{ podSelector: { matchLabels: { 'wstack/role': 'agent', 'wstack/coworkers': 'true' } } }]
    expect(coworkers.podSelector.matchLabels).toEqual({ 'wstack/role': 'agent', 'wstack/coworkers': 'true' })
    expect(coworkers.ingress).toEqual([{ from: peers }])
    expect(coworkers.egress).toEqual([{ to: peers }])

    // the office's default: coworkers on, LAN off
    const plain = render(office)
    expect(find(plain, 'StatefulSet', 'agent-ada').spec.template.metadata.labels).toMatchObject({ 'wstack/coworkers': 'true', 'wstack/lan': 'false' })
    // an office with coworkers off, and an agent that turns them back on
    const apart = render(withAgents({ network: { coworkers: true } }, {}, { network: { coworkers: false, lan: false } }))
    expect(find(apart, 'StatefulSet', 'agent-ada').spec.template.metadata.labels['wstack/coworkers']).toBe('true')
    expect(find(apart, 'StatefulSet', 'agent-bo').spec.template.metadata.labels['wstack/coworkers']).toBe('false')
  })

  test('the manager reaches the router, the converter, DNS and HTTPS (Discord, the API server), nothing else', () => {
    const manager = find(render(office), 'NetworkPolicy', 'manager').spec
    expect(manager.policyTypes).toEqual(['Ingress', 'Egress'])
    expect(manager.egress[0]).toEqual({ to: [{ podSelector: { matchLabels: { 'wstack/role': 'router' } } }], ports: [{ port: 8766 }] })
    expect(manager.egress[1]).toEqual({ to: [{ podSelector: { matchLabels: { 'wstack/role': 'converter' } } }], ports: [{ port: 8767 }] })
    expect(manager.egress[3]).toEqual({ to: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports: [{ port: 443, protocol: 'TCP' }, { port: 6443, protocol: 'TCP' }] })
    expect(manager.egress.length).toBe(4)
  })

  test('the router reaches only the egress proxy, which lets through api.anthropic.com:443 alone', () => {
    const docs = render(office)
    const router = find(docs, 'Deployment', 'router').spec.template
    expect(router.metadata.labels['wstack/egress']).toBe('anthropic')
    expect(env(router.spec.containers[0])).toMatchObject({ HTTPS_PROXY: 'http://egress-proxy.crew.svc:3128', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
    const only = find(docs, 'NetworkPolicy', 'anthropic-only').spec
    expect(only.podSelector.matchLabels).toEqual({ 'wstack/egress': 'anthropic' })
    expect(only.policyTypes).toEqual(['Egress'])
    expect(only.egress[0]).toEqual({ to: [{ podSelector: { matchLabels: { 'wstack/role': 'egress-proxy' } } }], ports: [{ port: 3128 }] })
    expect(only.egress.length).toBe(2)

    const config = find(docs, 'ConfigMap', 'egress-proxy').data!
    expect(config['tinyproxy.conf']).toContain('FilterDefaultDeny Yes')
    expect(config['tinyproxy.conf']).toContain('ConnectPort 443')
    expect(config['tinyproxy.conf']).toContain('Filter "/config/allow"')
    expect(config.allow).toBe('^api\\.anthropic\\.com:443$\n')
    const proxy = find(docs, 'NetworkPolicy', 'egress-proxy').spec
    expect(proxy.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { 'wstack/egress': 'anthropic' } } }], ports: [{ port: 3128 }] }])
    expect(proxy.egress[0].ports).toEqual([{ port: 443, protocol: 'TCP' }])
    const container = find(docs, 'Deployment', 'egress-proxy').spec.template.spec.containers[0]
    expect(container.image).toBe('wstack-proxy:latest')
    expect(container.securityContext).toMatchObject({ runAsNonRoot: true, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false })

    const more = render({ ...office, egressProxy: { allow: ['api.anthropic.com', 'bedrock-runtime.us-east-1.amazonaws.com'] } })
    expect(find(more, 'ConfigMap', 'egress-proxy').data!.allow).toBe('^api\\.anthropic\\.com:443$\n^bedrock-runtime\\.us-east-1\\.amazonaws\\.com:443$\n')
  })

  test('served ports: a LoadBalancer Service per port, open to its source ranges only', () => {
    const docs = render(withAgents({ ports: [{ port: 25565, from: ['100.64.0.0/10'] }, { port: 8080, protocol: 'TCP', from: ['192.168.1.0/24', '10.0.0.5/32'] }] }))
    expect(agentContainer(docs, 'ada').ports).toEqual([{ containerPort: 25565, protocol: 'TCP' }, { containerPort: 8080, protocol: 'TCP' }])
    expect(agentContainer(docs, 'bo').ports).toBeUndefined()
    const service = find(docs, 'Service', 'agent-ada-25565').spec
    expect(service).toEqual({
      type: 'LoadBalancer',
      selector: { 'app.kubernetes.io/part-of': 'wstack', 'wstack/role': 'agent', 'wstack/agent': 'ada' },
      ports: [{ port: 25565, targetPort: 25565, protocol: 'TCP' }],
      loadBalancerSourceRanges: ['100.64.0.0/10'],
    })
    expect(find(docs, 'Service', 'agent-ada-8080').spec.loadBalancerSourceRanges).toEqual(['192.168.1.0/24', '10.0.0.5/32'])
    const policy = find(docs, 'NetworkPolicy', 'agent-ada-8080').spec
    expect(policy.podSelector.matchLabels['wstack/agent']).toBe('ada')
    expect(policy.ingress).toEqual([
      {
        from: [
          { ipBlock: { cidr: '192.168.1.0/24' } },
          { ipBlock: { cidr: '10.0.0.5/32' } },
          { namespaceSelector: {}, podSelector: { matchLabels: { 'svccontroller.k3s.cattle.io/svcname': 'agent-ada-8080', 'svccontroller.k3s.cattle.io/svcnamespace': 'crew' } } },
        ],
        ports: [{ port: 8080, protocol: 'TCP' }],
      },
    ])
    // a port is served once on the node; the old raw ports are refused; a port says who it is for
    expect(() => render(withAgents({ ports: [{ port: 80, from: ['0.0.0.0/0'] }] }, { ports: [{ port: 80, from: ['0.0.0.0/0'] }] }))).toThrow(/port 80\/TCP is served by both ada and bo/)
    expect(() => render(withAgents({ ports: [{ port: 80, from: ['0.0.0.0/0'] }] }, { ports: [{ port: 80, protocol: 'UDP', from: ['0.0.0.0/0'] }] }))).not.toThrow()
    expect(() => render(withAgents({ ports: [{ containerPort: 80, hostPort: 80 }] }))).toThrow()
    expect(() => render(withAgents({ ports: [{ port: 80, from: [] }] }))).toThrow()
  })

  test('resources: the essential parts are Guaranteed and essential; agents reserve next to nothing', () => {
    const docs = render({ ...office, programs: { schedule: [{ agent: 'ada', at: '07:00', text: 'x' }] }, frontDoor: { enabled: true } })
    const guaranteed = (c: any) => {
      expect(c.resources.requests).toEqual(c.resources.limits)
      expect(c.resources.limits.cpu).toBeTruthy()
      expect(c.resources.limits.memory).toBeTruthy()
    }
    for (const name of ['manager', 'converter', 'router', 'egress-proxy', 'idle-nudge', 'schedule', 'front-door']) {
      const spec = find(docs, 'Deployment', name).spec.template.spec
      expect(spec.priorityClassName).toBe('wstack-essential')
      spec.containers.forEach(guaranteed)
    }
    expect(find(docs, 'Deployment', 'manager').spec.template.spec.containers.map((c: any) => c.resources.limits)).toEqual([{ cpu: '500m', memory: '512Mi' }])
    expect(find(docs, 'Deployment', 'converter').spec.template.spec.containers.map((c: any) => c.resources.limits)).toEqual([{ cpu: '1', memory: '1Gi' }])
    expect(find(docs, 'PriorityClass', 'wstack-essential').value).toBe(1000000)
    const agents = find(docs, 'PriorityClass', 'wstack-agent')
    expect(agents.value).toBe(1000)
    expect(agents.preemptionPolicy).toBe('Never')
    expect(pod(docs, 'ada').priorityClassName).toBe('wstack-agent')

    // caps: the office's, and an agent's own key by key; its docker gets the same
    const capped = render(withAgents({ resources: { memory: '16Gi' }, docker: true }, {}, { resources: { cpu: '4', memory: '8Gi' }, essentials: { router: { cpu: '1', memory: '2Gi' } } }))
    expect(agentContainer(capped, 'ada').resources).toEqual({ requests: { cpu: '10m', memory: '64Mi' }, limits: { cpu: '4', memory: '16Gi' } })
    expect(agentContainer(capped, 'bo').resources.limits).toEqual({ cpu: '4', memory: '8Gi' })
    expect(pod(capped, 'ada').containers.find((c: any) => c.name === 'docker').resources.limits).toEqual({ cpu: '4', memory: '16Gi' })
    expect(find(capped, 'Deployment', 'router').spec.template.spec.containers[0].resources.limits).toEqual({ cpu: '1', memory: '2Gi' })

    // a second office on the cluster uses the first one's PriorityClasses
    expect(has(render({ ...office, priorityClasses: { create: false } }), 'PriorityClass', 'wstack-essential')).toBe(false)
  })
})

describe.skipIf(!helm)('blind research runs', () => {
  test('off by default: no env, no policies, no Job rights', () => {
    const docs = render(office)
    expect(env(agentContainer(docs, 'ada')).WSTACK_BLIND).toBeUndefined()
    expect(has(docs, 'NetworkPolicy', 'blind-runs')).toBe(false)
    expect(JSON.stringify(find(docs, 'Role', 'manager').spec ?? find(docs, 'Role', 'manager'))).not.toContain('jobs')
    expect(JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!).postOffice.blind).toBeUndefined()
  })

  test("on for the office, off for one agent: that agent's runs, gateway, Jobs and network", () => {
    const docs = render(withAgents({}, { blind: false }, { blind: { enabled: true } }))
    const ada = agentContainer(docs, 'ada')
    expect(env(ada)).toMatchObject({ WSTACK_BLIND: '1', WSTACK_BLIND_PORT: '8791' })
    expect(ada.env.find((e: any) => e.name === 'WSTACK_POD_IP').valueFrom.fieldRef.fieldPath).toBe('status.podIP')
    expect(env(agentContainer(docs, 'bo')).WSTACK_BLIND).toBeUndefined()
    expect(find(docs, 'StatefulSet', 'agent-ada').spec.template.metadata.labels['wstack/blind']).toBe('true')
    expect(find(docs, 'StatefulSet', 'agent-bo').spec.template.metadata.labels['wstack/blind']).toBe('false')
    const blind = JSON.parse(find(docs, 'ConfigMap', 'manager').data!['manager.json']!).postOffice.blind
    expect(blind).toMatchObject({ agents: ['ada'], namespace: 'crew', image: 'wstack-agent:1', images: { ada: 'wstack-agent:1' } })
    expect(JSON.stringify(find(docs, 'Role', 'manager'))).toContain('"deletecollection"')
    const runs = find(docs, 'NetworkPolicy', 'blind-runs').spec
    expect(runs.ingress).toEqual([])
    expect(runs.egress[0].to[0].ipBlock).toEqual({ cidr: '0.0.0.0/0', except: ['10.42.0.0/16', '10.43.0.0/16'] })
    expect(runs.egress[2]).toEqual({ to: [{ podSelector: { matchLabels: { 'wstack/role': 'agent', 'wstack/blind': 'true' } } }], ports: [{ port: 8791 }] })
    expect(find(docs, 'NetworkPolicy', 'agents-blind').spec.ingress[0].from[0].podSelector.matchLabels).toEqual({ 'wstack/role': 'blind' })
  })
})
