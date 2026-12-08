import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// renders the chart with programs.backup and checks the backup pod. Needs helm on PATH; skipped without it.
const helm = Bun.which('helm') !== null
const chart = join(import.meta.dir, '..')

type Obj = { kind: string; metadata: { name: string }; data?: Record<string, string>; spec?: any }

function render(values: object): Obj[] {
  const file = join(mkdtempSync(join(tmpdir(), 'chart-')), 'values.json')
  writeFileSync(file, JSON.stringify(values))
  const result = Bun.spawnSync(['helm', 'template', 'crew', chart, '-n', 'crew', '-f', file], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  const docs = Bun.YAML.parse(result.stdout.toString()) as Obj[] | Obj
  return (Array.isArray(docs) ? docs : [docs]).filter(Boolean)
}

const find = (docs: Obj[], kind: string, name: string) => docs.find(d => d.kind === kind && d.metadata.name === name)

const team = {
  // images built and loaded by hand, as wstack-<part>:latest (the default is the release's on ghcr.io)
  images: { registry: '', tag: 'latest' },
  image: 'wstack-agent:latest',
  admins: ['1'],
  agents: [
    { id: 'ada', name: 'Ada', botId: '101' },
    { id: 'bo', name: 'Bo', botId: '102', home: { hostPath: '/srv/agents/bo' } },
  ],
}
const backup = { enabled: true, repository: 's3:https://example.com/bucket' }

describe.skipIf(!helm)('the chart: backups', () => {
  test('off unless enabled, and needs a repository', () => {
    expect(find(render(team), 'Deployment', 'backup')).toBeUndefined()
    expect(() => render({ ...team, programs: { backup: { enabled: true } } })).toThrow(/programs.backup.repository is needed/)
  })

  test('one pod with every home, /shared and the post office mounted, and the config that names them', () => {
    const docs = render({ ...team, programs: { backup } })
    const pod = find(docs, 'Deployment', 'backup')!.spec.template.spec
    const c = pod.containers[0]
    expect(c.image).toBe('wstack-backup:latest')
    expect(c.command).toEqual(['wstack-backup', 'run'])
    expect(c.env).toEqual([
      { name: 'WSTACK_BACKUP_CONFIG', value: '/config/backup.json' },
      { name: 'RESTIC_REPOSITORY', value: 's3:https://example.com/bucket' },
      { name: 'RESTIC_CACHE_DIR', value: '/cache' },
    ])
    expect(c.envFrom).toEqual([{ secretRef: { name: 'backup' } }])
    expect(pod.automountServiceAccountToken).toBe(false)
    expect(c.securityContext.capabilities).toEqual({ drop: ['ALL'], add: ['DAC_READ_SEARCH', 'DAC_OVERRIDE', 'CHOWN', 'FOWNER'] })

    const mounts = Object.fromEntries(c.volumeMounts.map((m: any) => [m.name, m.mountPath]))
    expect(mounts).toEqual({ config: '/config', cache: '/cache', 'home-ada': '/backup/home/ada', 'home-bo': '/backup/home/bo', shared: '/backup/shared', 'post-office': '/backup/post-office' })
    const volumes = Object.fromEntries(pod.volumes.map((v: any) => [v.name, v]))
    // an agent's home is its StatefulSet's volume, or the folder it already had on the node
    expect(volumes['home-ada'].persistentVolumeClaim).toEqual({ claimName: 'home-agent-ada-0' })
    expect(volumes['home-bo'].hostPath).toEqual({ path: '/srv/agents/bo', type: 'Directory' })
    expect(volumes.shared.persistentVolumeClaim).toEqual({ claimName: 'shared' })
    expect(volumes['post-office'].persistentVolumeClaim).toEqual({ claimName: 'manager-data' })

    const config = JSON.parse(find(docs, 'ConfigMap', 'backup')!.data!['backup.json']!)
    expect(config).toEqual({
      host: 'crew',
      schedule: '03:00',
      tz: 'UTC',
      keep: { daily: 7, weekly: 4, monthly: 6 },
      exclude: ['.cache'],
      options: [],
      targets: [
        { tag: 'home:ada', path: '/backup/home/ada', agent: 'ada' },
        { tag: 'home:bo', path: '/backup/home/bo', agent: 'bo' },
        { tag: 'shared', path: '/backup/shared' },
        { tag: 'post-office', path: '/backup/post-office' },
      ],
    })

    // nothing reaches it; it reaches its repository wherever that is
    const policy = find(docs, 'NetworkPolicy', 'backup')!.spec
    expect(policy).toEqual({ podSelector: { matchLabels: { 'wstack/role': 'backup' } }, policyTypes: ['Ingress', 'Egress'], ingress: [], egress: [{}] })
  })

  test('schedule, time zone, retention, secret, options and more volumes are settings', () => {
    const docs = render({
      ...team,
      shared: { hostPath: '/srv/shared' },
      programs: {
        backup: {
          ...backup,
          schedule: '30 */6 * * *',
          tz: 'America/New_York',
          keep: { daily: 14, monthly: 0 },
          secret: 'r2-backup',
          options: ['s3.region=auto'],
          volumes: [{ name: 'key', secret: { secretName: 'backup-ssh' } }],
          volumeMounts: [{ name: 'key', mountPath: '/ssh', readOnly: true }],
        },
      },
    })
    const config = JSON.parse(find(docs, 'ConfigMap', 'backup')!.data!['backup.json']!)
    // a key left out keeps the chart's default
    expect(config).toMatchObject({ schedule: '30 */6 * * *', tz: 'America/New_York', keep: { daily: 14, weekly: 4, monthly: 0 }, options: ['s3.region=auto'] })
    const pod = find(docs, 'Deployment', 'backup')!.spec.template.spec
    expect(pod.containers[0].envFrom).toEqual([{ secretRef: { name: 'r2-backup' } }])
    expect(pod.containers[0].volumeMounts.at(-1)).toEqual({ name: 'key', mountPath: '/ssh', readOnly: true })
    expect(pod.volumes.find((v: any) => v.name === 'shared').hostPath).toEqual({ path: '/srv/shared', type: 'Directory' })
    expect(pod.volumes.at(-1)).toEqual({ name: 'key', secret: { secretName: 'backup-ssh' } })
  })

  test('a schedule that is neither HH:MM nor cron is refused by the schema', () => {
    expect(() => render({ ...team, programs: { backup: { ...backup, schedule: '3am' } } })).toThrow(/does not match pattern/)
    expect(() => render({ ...team, programs: { backup: { ...backup, keep: { hourly: 3 } } } })).toThrow()
  })
})
