import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { compare } from '../deploy/chart-check.ts'

// the Helm chart must make what deploy/k8s.ts makes (deploy/chart-check.ts says where they differ
// on purpose). Needs helm on PATH; skipped without it.
const helm = Bun.which('helm') !== null

const full = {
  name: 'crew',
  image: 'registry.example/switchboard-agent:1.2.3',
  admins: ['1', '2'],
  members: ['3'],
  servers: ['900'],
  channels: ['901', '902'],
  router: { model: 'haiku', reading: false },
  timing: { burstMs: 1500, handoffAt: 0.8 },
  features: { handoff: true, tables: false },
  mode: 'tmux',
  agents: [
    { id: 'ada', name: 'Ada', botId: '101', instructions: 'Line one.\nLine "two": with: colons', remoteControl: 'Ada RC' },
    { id: 'bo', name: 'Bo', botId: '102', storage: '20Gi' },
    { id: 'cy', name: 'Cy', botId: '103', instructions: '' },
  ],
}

function teamFile(team: object): string {
  const path = join(mkdtempSync(join(tmpdir(), 'chart-')), 'team.json')
  writeFileSync(path, JSON.stringify(team))
  return path
}

describe.skipIf(!helm)('the Helm chart', () => {
  test('matches k8s.ts for the example team', () => {
    expect(compare(join(import.meta.dir, '../deploy/team.example.json'), 'workshop')).toEqual([])
  })
  test('matches k8s.ts with every option set (tmux, Remote Control, timing, features, no reading)', () => {
    expect(compare(teamFile(full), 'crew')).toEqual([])
  })
  test('matches k8s.ts for a team with no agents yet', () => {
    expect(compare(teamFile({ name: 'empty', image: 'x', admins: [], agents: [] }), 'empty')).toEqual([])
  })
})
