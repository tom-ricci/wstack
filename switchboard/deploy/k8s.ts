#!/usr/bin/env bun
/**
 * Turns one file that describes a team (deploy/team.example.json) into the Kubernetes objects
 * that run it: a namespace, one agent per StatefulSet with a volume for its home, the manager,
 * and the rules that keep each of them to its own business.
 *
 *   bun deploy/k8s.ts team.json > team.json.k8s
 *   kubectl apply -f team.json.k8s
 *
 * Secrets are not in the team file and not in the output. Each agent's bot token, and the Claude
 * login the agents use, are Kubernetes Secrets created separately:
 *
 *   kubectl -n <team> create secret generic agent-<id> --from-literal=DISCORD_BOT_TOKEN=...
 *   kubectl -n <team> create secret generic claude-login --from-literal=CLAUDE_CODE_OAUTH_TOKEN=...
 *
 * What the rules enforce:
 * - An agent's pod gets no Kubernetes credentials at all, so it cannot see or touch anything in
 *   the cluster, its siblings included.
 * - The manager may get, delete and (to stop them) scale the agents named in the team file, and
 *   nothing else. Deleting a pod is how one is restarted: its StatefulSet starts it again.
 * - Agents can reach the internet and the manager. They cannot reach each other, and nothing but
 *   the agents can reach the manager.
 */

import { readFileSync } from 'fs'

type Team = {
  name: string
  image: string
  admins: string[]
  members?: string[]
  servers?: string[]
  channels?: string[]
  router?: { model?: string; reading?: boolean }
  /** Passed to every agent's harness as they are (see Timing and Features in src/config.ts). */
  timing?: Record<string, number>
  features?: Record<string, boolean>
  /**
   * How agents run: headless, with switchboard hosting the session through the Agent SDK (the
   * default), or Claude Code in tmux with switchboard as its channel ("tmux", also "tui"), which
   * keeps a terminal to attach to.
   */
  mode?: 'sdk' | 'tmux' | 'tui'
  /** remoteControl: the agent's session shows in claude.ai/code and the Claude app under this name (headless only). */
  agents: { id: string; name: string; botId: string; instructions?: string; storage?: string; remoteControl?: string }[]
}

const team = JSON.parse(readFileSync(process.argv[2] ?? 'deploy/team.example.json', 'utf8')) as Team
const ns = team.name
const docs: unknown[] = []
const labels = (role: string, id?: string) => ({ 'app.kubernetes.io/part-of': 'switchboard', 'switchboard/role': role, ...(id ? { 'switchboard/agent': id } : {}) })

docs.push({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns } })

// ---------------------------------------------------------------- the manager

const managerConfig = {
  port: 8765,
  host: '0.0.0.0',
  model: team.router?.model ?? 'sonnet',
  reading: team.router?.reading ?? true,
  runner: 'kubernetes',
  namespace: ns,
  // inside the manager's pod; read with kubectl exec. manager.jsonl sits beside it
  log: '/tmp/decisions.jsonl',
  agents: team.agents.map(a => ({ id: a.botId, name: a.name, pod: `agent-${a.id}-0`, statefulSet: `agent-${a.id}` })),
}
docs.push({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'manager', namespace: ns }, data: { 'manager.json': JSON.stringify(managerConfig, null, 1) } })
docs.push({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'manager', namespace: ns } })
docs.push({
  apiVersion: 'rbac.authorization.k8s.io/v1',
  kind: 'Role',
  metadata: { name: 'manager', namespace: ns },
  rules: [
    // by name: the manager can act on these pods and no others, and cannot list or create any
    { apiGroups: [''], resources: ['pods'], resourceNames: team.agents.map(a => `agent-${a.id}-0`), verbs: ['get', 'delete'] },
    { apiGroups: ['apps'], resources: ['statefulsets/scale'], resourceNames: team.agents.map(a => `agent-${a.id}`), verbs: ['get', 'patch'] },
  ],
})
docs.push({
  apiVersion: 'rbac.authorization.k8s.io/v1',
  kind: 'RoleBinding',
  metadata: { name: 'manager', namespace: ns },
  subjects: [{ kind: 'ServiceAccount', name: 'manager', namespace: ns }],
  roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'manager' },
})
docs.push({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'manager', namespace: ns, labels: labels('manager') },
  spec: {
    replicas: 1,
    selector: { matchLabels: labels('manager') },
    template: {
      metadata: { labels: labels('manager') },
      spec: {
        serviceAccountName: 'manager',
        containers: [
          {
            name: 'manager',
            image: team.image,
            imagePullPolicy: 'IfNotPresent',
            command: ['bun', '/opt/switchboard/src/manager.ts'],
            env: [{ name: 'SWITCHBOARD_MANAGER_CONFIG', value: '/config/manager.json' }, { name: 'IS_SANDBOX', value: '1' }],
            // manager-admin holds SWITCHBOARD_ADMIN_SECRET, without which nobody can order a stop or restart
            envFrom: [{ secretRef: { name: 'claude-login' } }, { secretRef: { name: 'manager-admin', optional: true } }],
            ports: [{ containerPort: 8765 }],
            volumeMounts: [{ name: 'config', mountPath: '/config', readOnly: true }],
            readinessProbe: { httpGet: { path: '/', port: 8765 }, periodSeconds: 5 },
          },
        ],
        volumes: [{ name: 'config', configMap: { name: 'manager' } }],
      },
    },
  },
})
docs.push({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'manager', namespace: ns }, spec: { selector: labels('manager'), ports: [{ port: 8765 }] } })

// ---------------------------------------------------------------- the agents

docs.push({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'agent', namespace: ns }, automountServiceAccountToken: false })

for (const agent of team.agents) {
  const config = {
    admins: team.admins,
    members: team.members ?? [],
    agents: team.agents.filter(a => a.id !== agent.id).map(a => a.botId),
    servers: team.servers ?? [],
    channels: team.channels ?? [],
    router: `http://manager.${ns}.svc:8765`,
    ...(team.timing ? { timing: team.timing } : {}),
    ...(team.features ? { features: team.features } : {}),
  }
  docs.push({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: `agent-${agent.id}`, namespace: ns },
    data: { 'config.json': JSON.stringify(config, null, 1), 'CLAUDE.md': agent.instructions ?? '' },
  })
  docs.push({
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name: `agent-${agent.id}`, namespace: ns, labels: labels('agent', agent.id) },
    spec: {
      serviceName: `agent-${agent.id}`,
      replicas: 1,
      selector: { matchLabels: labels('agent', agent.id) },
      template: {
        metadata: { labels: labels('agent', agent.id) },
        spec: {
          serviceAccountName: 'agent',
          automountServiceAccountToken: false,
          // long enough for a turn in progress to be told and to stop
          terminationGracePeriodSeconds: 20,
          containers: [
            {
              name: 'agent',
              image: team.image,
              imagePullPolicy: 'IfNotPresent',
              env: [
                { name: 'SWITCHBOARD_CONFIG', value: '/config/config.json' },
                { name: 'AGENT_INSTRUCTIONS', value: '/config/CLAUDE.md' },
                { name: 'IS_SANDBOX', value: '1' },
                // headless sessions hosted through the Agent SDK, unless the team asks for tmux
                ...(team.mode === 'tmux' || team.mode === 'tui' ? [] : [{ name: 'SWITCHBOARD_MODE', value: 'sdk' }]),
                ...(agent.remoteControl ? [{ name: 'SWITCHBOARD_REMOTE_CONTROL', value: agent.remoteControl }] : []),
              ],
              // the bot token and the Claude login come from Secrets, never from this file
              envFrom: [{ secretRef: { name: `agent-${agent.id}` } }, { secretRef: { name: 'claude-login' } }],
              volumeMounts: [
                { name: 'home', mountPath: '/home/agent' },
                { name: 'config', mountPath: '/config', readOnly: true },
              ],
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
            },
          ],
          volumes: [{ name: 'config', configMap: { name: `agent-${agent.id}` } }],
        },
      },
      volumeClaimTemplates: [
        { metadata: { name: 'home' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: agent.storage ?? '10Gi' } } } },
      ],
    },
  })
}

// ---------------------------------------------------------------- who can reach whom

docs.push({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: 'agents', namespace: ns },
  spec: {
    podSelector: { matchLabels: { 'switchboard/role': 'agent' } },
    policyTypes: ['Ingress', 'Egress'],
    ingress: [], // nothing reaches an agent
    egress: [
      { to: [{ podSelector: { matchLabels: { 'switchboard/role': 'manager' } } }], ports: [{ port: 8765 }] },
      // the internet, but not the cluster's own addresses, so not each other and not the API server
      { to: [{ ipBlock: { cidr: '0.0.0.0/0', except: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] } }] },
      { to: [{ namespaceSelector: {}, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }], ports: [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }] },
    ],
  },
})
docs.push({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: 'manager', namespace: ns },
  spec: {
    podSelector: { matchLabels: { 'switchboard/role': 'manager' } },
    policyTypes: ['Ingress'],
    ingress: [{ from: [{ podSelector: { matchLabels: { 'switchboard/role': 'agent' } } }], ports: [{ port: 8765 }] }],
  },
})

// one List holding every object, as JSON, which kubectl reads as it does YAML
console.log(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: docs }, null, 2))
