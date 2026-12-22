import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// which image each of the office's parts runs. Needs helm on PATH; skipped without it.
const helm = Bun.which('helm') !== null
const chart = join(import.meta.dir, '..')
const { appVersion } = Bun.YAML.parse(readFileSync(join(chart, 'Chart.yaml'), 'utf8')) as { appVersion: string }

type Obj = { kind: string; metadata: { name: string }; spec?: any }

function render(values: object): Obj[] {
  const file = join(mkdtempSync(join(tmpdir(), 'chart-')), 'values.json')
  writeFileSync(file, JSON.stringify(values))
  const result = Bun.spawnSync(['helm', 'template', 'crew', chart, '-n', 'crew', '-f', file], { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  const docs = Bun.YAML.parse(result.stdout.toString()) as Obj[] | Obj
  return (Array.isArray(docs) ? docs : [docs]).filter(Boolean)
}

// every container of the office's own, by "<object>/<container>"
function images(docs: Obj[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const d of docs) {
    for (const c of d.spec?.template?.spec?.containers ?? []) out[`${d.metadata.name}/${c.name}`] = c.image
  }
  return out
}

// an office with every part on: the agents, the manager and converter, the router, the programs,
// the egress proxy, backups and airlock
const office = {
  admins: ['1'],
  servers: ['900'],
  bot: { enabled: true },
  agents: [
    { id: 'ada', botId: '101', desktop: true },
    { id: 'bo', botId: '102', image: 'registry.example/bo:7' },
  ],
  programs: {
    schedule: [{ agent: 'ada', at: '07:00', text: 'good morning' }],
    backup: { enabled: true, repository: 's3:https://s3.example.com/backups' },
    airlock: { enabled: true, agent: 'ada', github: { login: 'ada-bot' } },
  },
}

const ours = (all: Record<string, string>) =>
  Object.fromEntries(Object.entries(all).filter(([name]) => !name.endsWith('/docker') && !name.includes('device-plugin')))

describe.skipIf(!helm)('the images', () => {
  test('by default, the release of the chart itself, from ghcr.io', () => {
    const all = ours(images(render(office)))
    const at = (part: string) => `ghcr.io/tom-ricci/wstack-${part}:${appVersion}`
    expect(all).toEqual({
      'agent-ada/agent': at('agent'),
      'agent-ada/desktop': at('desktop'),
      // an agent's own image wins
      'agent-bo/agent': 'registry.example/bo:7',
      'manager/manager': at('manager'),
      'converter/converter': at('convert'),
      'router/router': at('router'),
      'egress-proxy/proxy': at('proxy'),
      'idle-nudge/idle-nudge': at('program'),
      'schedule/schedule': at('program'),
      'airlock/airlock': at('program'),
      'airlock-intake/intake': at('router'),
      'backup/backup': at('backup'),
    })
  })

  test('images loaded by hand: wstack-<part>:latest', () => {
    const all = ours(images(render({ ...office, images: { registry: '', tag: 'latest' } })))
    expect(all['agent-ada/agent']).toBe('wstack-agent:latest')
    expect(all['manager/manager']).toBe('wstack-manager:latest')
    expect(all['egress-proxy/proxy']).toBe('wstack-proxy:latest')
    expect(all['backup/backup']).toBe('wstack-backup:latest')
  })

  test('another registry and tag, and an image named whole', () => {
    const all = ours(images(render({ ...office, images: { registry: 'registry.example/me/', tag: '1.2.3' }, managerImage: 'mine:1' })))
    expect(all['agent-ada/agent']).toBe('registry.example/me/wstack-agent:1.2.3')
    expect(all['router/router']).toBe('registry.example/me/wstack-router:1.2.3')
    expect(all['manager/manager']).toBe('mine:1')
  })
})
