import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  backupAll,
  backupArgs,
  BEFORE_RESTORE,
  check,
  findTarget,
  forgetArgs,
  listSnapshots,
  pick,
  readBackupOutput,
  restore,
  restoreArgs,
  resticRunner,
  type Config,
  type Restic,
  type Snapshot,
} from './backup.ts'

const config: Config = {
  host: 'crew',
  schedule: '03:00',
  tz: 'America/New_York',
  keep: { daily: 7, weekly: 4, monthly: 0 },
  exclude: ['.cache'],
  options: ['s3.region=auto'],
  targets: [
    { tag: 'home:ada', path: '/backup/home/ada', agent: 'ada' },
    { tag: 'home:bo', path: '/backup/home/bo', agent: 'bo' },
    { tag: 'shared', path: '/backup/shared' },
    { tag: 'post-office', path: '/backup/post-office' },
  ],
}

describe('the backup program', () => {
  test('restic is told the host, a tag per target, the excludes and the options', () => {
    expect(backupArgs(config, config.targets[0]!)).toEqual([
      '-o', 's3.region=auto',
      'backup', '/backup/home/ada',
      '--host', 'crew',
      '--tag', 'wstack', '--tag', 'home:ada',
      '--exclude-caches', '--exclude', '.cache',
      '--retry-lock', '30m', '--json',
    ])
  })

  test('retention: per tag set, only what is kept above 0, only this office’s snapshots', () => {
    expect(forgetArgs(config)).toEqual([
      '-o', 's3.region=auto',
      'forget', '--prune', '--host', 'crew', '--tag', 'wstack', '--group-by', 'host,tags',
      '--keep-daily', '7', '--keep-weekly', '4',
      '--retry-lock', '30m',
    ])
  })

  test('a restore puts the snapshot’s own folder back where the target is mounted now', () => {
    const s: Snapshot = { id: 'abcdef0123', time: '2026-12-01T08:00:00Z', paths: ['/old/home/ada'] }
    expect(restoreArgs(config, s, config.targets[0]!)).toEqual(['-o', 's3.region=auto', 'restore', 'abcdef0123:/old/home/ada', '--target', '/backup/home/ada', '--delete', '--retry-lock', '30m'])
  })

  test('a bad config is refused before anything runs', () => {
    expect(check(config)).toEqual([])
    expect(check({ ...config, schedule: '3am', tz: 'Mars/Base', keep: { daily: 0 }, targets: [] })).toEqual([
      'schedule must be HH:MM or five cron fields: 3am',
      'no time zone Mars/Base',
      'keep needs at least one of daily, weekly, monthly above 0',
      'nothing to back up',
    ])
  })

  test('targets by agent id, or by volume', () => {
    expect(findTarget(config, 'bo', undefined).path).toBe('/backup/home/bo')
    expect(findTarget(config, undefined, 'post-office').path).toBe('/backup/post-office')
    expect(() => findTarget(config, 'cy', undefined)).toThrow('no agent cy')
    expect(() => findTarget(config, undefined, 'home:ada')).toThrow('no volume home:ada (shared, post-office)')
  })

  test('--from: latest, a date in the schedule’s time zone, a time, or a snapshot id', () => {
    const snaps: Snapshot[] = [
      { id: 'aaaa1111', time: '2026-11-30T08:00:00Z', paths: ['/p'], tags: ['wstack', 'home:ada'] },
      // 2026-12-02 01:00 UTC is still 2026-12-01 in New York
      { id: 'bbbb2222', time: '2026-12-02T01:00:00Z', paths: ['/p'], tags: ['wstack', 'home:ada'] },
      { id: 'cccc3333', time: '2026-12-03T08:00:00Z', paths: ['/p'], tags: ['wstack', 'home:ada'] },
      { id: 'dddd4444', time: '2026-12-04T08:00:00Z', paths: ['/p'], tags: ['wstack', 'home:ada', BEFORE_RESTORE] },
    ]
    const tz = 'America/New_York'
    expect(pick(snaps, 'latest', tz).id).toBe('cccc3333')
    expect(pick(snaps, '2026-12-01', tz).id).toBe('bbbb2222')
    expect(pick(snaps, '2026-12-01', 'UTC').id).toBe('aaaa1111')
    expect(pick(snaps, '2026-12-02T00:00:00Z', tz).id).toBe('aaaa1111')
    // a snapshot taken before a restore is only ever picked by its id
    expect(pick(snaps, 'dddd', tz).id).toBe('dddd4444')
    expect(() => pick(snaps, '2026-11-01', tz)).toThrow('no snapshot for 2026-11-01')
    expect(() => pick(snaps, 'yesterday', tz)).toThrow(/--from takes/)
    expect(() => pick([...snaps, { ...snaps[0]!, id: 'aaaa9999' }], 'aaaa', tz)).toThrow(/more than one/)
  })

  test('restic’s json: the summary, and the files it couldn’t read', () => {
    const out = [
      '{"message_type":"status","percent_done":0.5}',
      '{"message_type":"error","error":{"message":"permission denied"},"during":"archival","item":"/backup/home/ada/x"}',
      '{"message_type":"summary","files_new":2,"files_changed":1,"data_added":1000,"total_files_processed":3,"snapshot_id":"0123456789abcdef"}',
    ].join('\n')
    expect(readBackupOutput(out)).toEqual({
      summary: { message_type: 'summary', files_new: 2, files_changed: 1, data_added: 1000, total_files_processed: 3, snapshot_id: '0123456789abcdef' } as any,
      errors: ['/backup/home/ada/x: permission denied'],
    })
  })

  test('a repository that is not there yet is made; one that can’t be read stops the run', async () => {
    const calls: string[][] = []
    const fake =
      (catCode: number): Restic =>
      async args => {
        calls.push(args)
        if (args.includes('cat')) return { code: catCode, out: '', err: 'nope' }
        return { code: 0, out: '', err: '' }
      }
    const lines: string[] = []
    const none = { ...config, options: [], targets: [{ tag: 'shared', path: '/no/such/folder' }] }
    expect(await backupAll(none, fake(10), l => lines.push(l))).toBe(true)
    expect(calls.map(a => a[0])).toEqual(['cat', 'init', 'forget'])
    expect(lines).toEqual(['made the repository', "shared: /no/such/folder isn't there; skipped"])
    calls.length = 0
    expect(await backupAll(none, fake(1), () => {})).toBe(false)
    expect(calls.map(a => a[0])).toEqual(['cat'])
  })
})

// a real restic against a repository in a folder: backs up two fake homes, then puts one back
const restic = Bun.which('restic') !== null
describe.skipIf(!restic)('the backup program, with restic', () => {
  test('back up, forget, and restore one agent’s home alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'backup-'))
    try {
      const ada = join(dir, 'home/ada')
      const bo = join(dir, 'home/bo')
      for (const d of [ada, bo, join(ada, 'notes'), join(ada, '.cache')]) mkdirSync(d, { recursive: true })
      writeFileSync(join(ada, 'notes/memory.md'), 'remember this')
      writeFileSync(join(ada, '.cache/big'), 'not worth keeping')
      writeFileSync(join(bo, 'work.txt'), 'bo v1')
      const c: Config = {
        host: 'test',
        schedule: '03:00',
        keep: { daily: 7 },
        exclude: ['.cache'],
        targets: [
          { tag: 'home:ada', path: ada, agent: 'ada' },
          { tag: 'home:bo', path: bo, agent: 'bo' },
        ],
      }
      const run = resticRunner({ RESTIC_REPOSITORY: join(dir, 'repo'), RESTIC_PASSWORD: 'test', RESTIC_CACHE_DIR: join(dir, 'cache') })
      const log: string[] = []
      expect(await backupAll(c, run, l => log.push(l))).toBe(true)
      expect(log[0]).toBe('made the repository')
      expect((await listSnapshots(c, run, 'home:ada')).length).toBe(1)

      // ada's home goes wrong; bo's changes and must stay as it is
      writeFileSync(join(ada, 'notes/memory.md'), 'overwritten')
      writeFileSync(join(ada, 'junk'), 'junk')
      writeFileSync(join(bo, 'work.txt'), 'bo v2')
      const { restored, before } = await restore(c, findTarget(c, 'ada', undefined), 'latest', run, () => {})
      expect(restored.tags).toContain('home:ada')
      expect(readFileSync(join(ada, 'notes/memory.md'), 'utf8')).toBe('remember this')
      expect(existsSync(join(ada, 'junk'))).toBe(false)
      expect(readdirSync(ada).sort()).toEqual(['notes'])
      expect(readFileSync(join(bo, 'work.txt'), 'utf8')).toBe('bo v2')

      // what was there before the restore was kept, and can be put back by its id
      const snaps = await listSnapshots(c, run, 'home:ada')
      expect(snaps.find(s => s.id === before)?.tags).toContain(BEFORE_RESTORE)
      await restore(c, findTarget(c, 'ada', undefined), before!.slice(0, 8), run, () => {})
      expect(readFileSync(join(ada, 'junk'), 'utf8')).toBe('junk')

      // forget keeps one a day per tag set (with one day kept: restic keeps more while there are
      // fewer days than asked for); the before-restore snapshots are a set of their own
      expect(await backupAll({ ...c, keep: { daily: 1 } }, run, () => {})).toBe(true)
      const kept = await listSnapshots(c, run)
      expect(kept.filter(s => s.tags?.includes('home:bo')).length).toBe(1)
      expect(kept.filter(s => s.tags?.includes('home:ada') && !s.tags.includes(BEFORE_RESTORE)).length).toBe(1)
      expect(kept.filter(s => s.tags?.includes(BEFORE_RESTORE)).length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
