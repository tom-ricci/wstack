#!/usr/bin/env bun
/**
 * Backups with restic: every agent's home, /shared and the post office's records, on a schedule,
 * to any restic repository, each in snapshots of its own so one agent can be restored alone.
 *
 *   wstack-backup [run]                           back up on the schedule, forever (the pod's command)
 *   wstack-backup now                             back up everything once, then forget and prune
 *   wstack-backup snapshots [<id> | --volume <v>] list the snapshots, newest last
 *   wstack-backup restore <id> --from <when>      put an agent's home back as it was (stop it first)
 *   wstack-backup restore --volume <v> --from <when>   the same for shared or post-office
 *
 * <when> is latest, a date (2026-12-01: the newest backup taken that day or before, in the
 * schedule's time zone), a time (2026-12-01T12:00:00Z) or a snapshot id.
 *
 * The config (WSTACK_BACKUP_CONFIG, /config/backup.json by default) is made by the chart:
 * { host, schedule, tz, keep: { daily, weekly, monthly }, exclude, options, targets: [{ tag, path, agent? }] }.
 * The repository and its keys are restic's own environment: RESTIC_REPOSITORY, RESTIC_PASSWORD,
 * AWS_ACCESS_KEY_ID...
 */

import { existsSync, readdirSync, readFileSync } from 'fs'
import { due, parseSchedule, wallClock } from './cron.ts'

export type Target = { tag: string; path: string; agent?: string }
export type Keep = { daily?: number; weekly?: number; monthly?: number }
export type Config = { host: string; schedule: string; tz?: string; keep: Keep; exclude?: string[]; options?: string[]; targets: Target[] }
export type Snapshot = { id: string; short_id?: string; time: string; tags?: string[]; paths: string[] }
export type Result = { code: number; out: string; err: string }
/** Runs restic with these arguments. */
export type Restic = (args: string[]) => Promise<Result>

/** Every snapshot carries this tag, so forget never touches anything else in a shared repository. */
export const TAG = 'wstack'
/** The snapshot taken of a home just before a restore overwrites it. */
export const BEFORE_RESTORE = 'before-restore'
/** How long a command waits for another's lock on the repository (a backup and a restore at once). */
const RETRY_LOCK = '30m'

/** The problems with a config, before anything runs. */
export function check(config: Config): string[] {
  const problems: string[] = []
  try {
    parseSchedule(config.schedule)
  } catch (err) {
    problems.push(String((err as Error).message))
  }
  try {
    wallClock(new Date(), config.tz)
  } catch {
    problems.push(`no time zone ${config.tz}`)
  }
  const keep = Object.values(config.keep ?? {}).filter(n => typeof n === 'number' && n > 0)
  if (keep.length === 0) problems.push('keep needs at least one of daily, weekly, monthly above 0')
  if (!config.host) problems.push('no host')
  if (!config.targets?.length) problems.push('nothing to back up')
  return problems
}

const global = (c: Config) => (c.options ?? []).flatMap(o => ['-o', o])

export function backupArgs(c: Config, t: Target, extraTags: string[] = []): string[] {
  return [
    ...global(c),
    'backup',
    t.path,
    '--host',
    c.host,
    ...[TAG, t.tag, ...extraTags].flatMap(tag => ['--tag', tag]),
    '--exclude-caches',
    ...(c.exclude ?? []).flatMap(e => ['--exclude', e]),
    '--retry-lock',
    RETRY_LOCK,
    '--json',
  ]
}

/** Retention, per target: each tag set (home:ada, shared...) keeps its own days, weeks and months. */
export function forgetArgs(c: Config): string[] {
  const keep = Object.entries({ daily: c.keep.daily, weekly: c.keep.weekly, monthly: c.keep.monthly }).filter(([, n]) => n && n > 0)
  return [...global(c), 'forget', '--prune', '--host', c.host, '--tag', TAG, '--group-by', 'host,tags', ...keep.flatMap(([k, n]) => [`--keep-${k}`, String(n)]), '--retry-lock', RETRY_LOCK]
}

export function snapshotsArgs(c: Config, tag = TAG): string[] {
  return [...global(c), 'snapshots', '--json', '--host', c.host, '--tag', tag]
}

export function restoreArgs(c: Config, snapshot: Snapshot, target: Target): string[] {
  // the snapshot's own path, in case the mount moved since; --delete takes out what the snapshot hasn't
  return [...global(c), 'restore', `${snapshot.id}:${snapshot.paths[0]}`, '--target', target.path, '--delete', '--retry-lock', RETRY_LOCK]
}

/** The target an agent id (or, with volume, shared or post-office) names. */
export function findTarget(c: Config, id: string | undefined, volume: string | undefined): Target {
  const t = volume ? c.targets.find(t => t.tag === volume && !t.agent) : c.targets.find(t => t.agent === id)
  if (!t) throw new Error(volume ? `no volume ${volume} (${c.targets.filter(t => !t.agent).map(t => t.tag).join(', ')})` : `no agent ${id}`)
  return t
}

/**
 * The snapshot `from` names: latest, a date (the newest taken that day or before, in tz), a time,
 * or a snapshot id. Dates and latest skip the snapshots taken just before a restore.
 */
export function pick(snapshots: Snapshot[], from: string, tz?: string): Snapshot {
  const regular = snapshots.filter(s => !s.tags?.includes(BEFORE_RESTORE))
  const newest = (list: Snapshot[]) => list.toSorted((a, b) => Date.parse(a.time) - Date.parse(b.time)).at(-1)
  let found: Snapshot | undefined
  if (from === 'latest') found = newest(regular)
  else if (/^\d{4}-\d{2}-\d{2}$/.test(from)) found = newest(regular.filter(s => wallClock(new Date(s.time), tz).date <= from))
  else if (/^\d{4}-\d{2}-\d{2}T/.test(from)) {
    const at = Date.parse(from)
    if (Number.isNaN(at)) throw new Error(`not a time: ${from}`)
    found = newest(regular.filter(s => Date.parse(s.time) <= at))
  } else if (/^[0-9a-f]{4,64}$/.test(from)) {
    const matches = snapshots.filter(s => s.id.startsWith(from))
    if (matches.length > 1) throw new Error(`more than one snapshot starts with ${from}`)
    found = matches[0]
  } else throw new Error(`--from takes latest, a date (2026-12-01), a time (2026-12-01T12:00:00Z) or a snapshot id, not ${from}`)
  if (!found) throw new Error(`no snapshot for ${from}`)
  return found
}

type Summary = { snapshot_id?: string; files_new?: number; files_changed?: number; data_added?: number; total_files_processed?: number }

/** The summary and the errors in restic's --json output. */
export function readBackupOutput(out: string): { summary?: Summary; errors: string[] } {
  let summary: Summary | undefined
  const errors: string[] = []
  for (const line of out.split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      const m = JSON.parse(line)
      if (m.message_type === 'summary') summary = m
      if (m.message_type === 'error') errors.push(`${m.item ?? ''}: ${m.error?.message ?? JSON.stringify(m.error)}`)
    } catch {}
  }
  return { summary, errors }
}

const mb = (n = 0) => `${(n / 1e6).toFixed(1)} MB`

export type Log = (line: string) => void

/** Makes the repository if there is none yet (restic says 10 when it can't find one). */
export async function ensureRepository(c: Config, restic: Restic, log: Log): Promise<boolean> {
  const r = await restic([...global(c), 'cat', 'config'])
  if (r.code === 0) return true
  if (r.code !== 10) {
    log(`the repository can't be read: ${r.err.trim()}`)
    return false
  }
  const init = await restic([...global(c), 'init'])
  if (init.code !== 0) log(`the repository can't be made: ${init.err.trim()}`)
  else log('made the repository')
  return init.code === 0
}

/** Backs up one target. Returns the new snapshot's id, or null if it failed. */
async function backupOne(c: Config, t: Target, restic: Restic, log: Log, extraTags: string[] = []): Promise<string | null> {
  const r = await restic(backupArgs(c, t, extraTags))
  const { summary, errors } = readBackupOutput(r.out)
  for (const e of errors.slice(0, 20)) log(`${t.tag}: ${e}`)
  // 3: the snapshot was made, but some files couldn't be read
  if ((r.code === 0 || r.code === 3) && summary?.snapshot_id) {
    log(`${t.tag}: snapshot ${summary.snapshot_id.slice(0, 8)}, ${summary.total_files_processed ?? 0} files (${summary.files_new ?? 0} new, ${summary.files_changed ?? 0} changed), ${mb(summary.data_added)} added${r.code === 3 ? `, ${errors.length} unreadable` : ''}`)
    return summary.snapshot_id
  }
  log(`${t.tag}: failed (restic ${r.code}): ${r.err.trim().split('\n').slice(-3).join(' / ')}`)
  return null
}

/** One backup of everything, then forget and prune. True if every target was backed up. */
export async function backupAll(c: Config, restic: Restic, log: Log): Promise<boolean> {
  if (!(await ensureRepository(c, restic, log))) return false
  let ok = true
  for (const t of c.targets) {
    // an agent that has never started has no volume yet; a missing folder is not an error
    if (!existsSync(t.path)) {
      log(`${t.tag}: ${t.path} isn't there; skipped`)
      continue
    }
    if (!(await backupOne(c, t, restic, log))) ok = false
  }
  const f = await restic(forgetArgs(c))
  if (f.code !== 0) {
    log(`forget --prune failed (restic ${f.code}): ${f.err.trim().split('\n').slice(-3).join(' / ')}`)
    ok = false
  }
  return ok
}

export async function listSnapshots(c: Config, restic: Restic, tag = TAG): Promise<Snapshot[]> {
  const r = await restic(snapshotsArgs(c, tag))
  if (r.code !== 0) throw new Error(`restic snapshots failed (${r.code}): ${r.err.trim()}`)
  return (JSON.parse(r.out || '[]') as Snapshot[] | null) ?? []
}

/** The newest backup's time, so a restart knows whether one is due. */
export async function lastBackup(c: Config, restic: Restic): Promise<Date | null> {
  const all = await listSnapshots(c, restic)
  const times = all.map(s => Date.parse(s.time)).filter(t => !Number.isNaN(t))
  return times.length ? new Date(Math.max(...times)) : null
}

/**
 * Puts a target back as a snapshot had it. What is there now is backed up first (tagged
 * before-restore), so a restore can itself be undone. The agent (or, for post-office, the manager)
 * must be stopped first: nothing here can see whether it is.
 */
export async function restore(c: Config, target: Target, from: string, restic: Restic, log: Log): Promise<{ restored: Snapshot; before: string | null }> {
  const snapshot = pick(await listSnapshots(c, restic, target.tag), from, c.tz)
  let before: string | null = null
  if (existsSync(target.path) && readdirSync(target.path).length > 0) {
    before = await backupOne(c, target, restic, log, [BEFORE_RESTORE])
    if (!before) throw new Error(`couldn't back up ${target.path} before restoring over it; nothing was changed`)
  }
  log(`${target.tag}: restoring snapshot ${snapshot.id.slice(0, 8)} of ${snapshot.time}`)
  const r = await restic(restoreArgs(c, snapshot, target))
  if (r.code !== 0) throw new Error(`restic restore failed (${r.code}): ${r.err.trim()}${before ? `; what was there before is snapshot ${before.slice(0, 8)}` : ''}`)
  log(`${target.tag}: restored snapshot ${snapshot.id.slice(0, 8)} of ${snapshot.time}${before ? `; what was there before is snapshot ${before.slice(0, 8)}` : ''}`)
  return { restored: snapshot, before }
}

/** Runs the restic on PATH, with this process's environment and any more given. */
export function resticRunner(env: Record<string, string> = {}): Restic {
  return async args => {
    const p = Bun.spawn(['restic', ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { code, out, err }
  }
}

/** How long to wait after a failed backup before trying again. */
export const RETRY_MS = 30 * 60_000

/** Backs up whenever the schedule says, forever. A run missed while the pod was down happens at start. */
async function daemon(c: Config, restic: Restic, log: Log): Promise<never> {
  const cron = parseSchedule(c.schedule)
  let last: Date | null = null
  try {
    last = await lastBackup(c, restic)
  } catch {}
  log(`backing up ${c.targets.map(t => t.tag).join(', ')} at "${c.schedule}" (${c.tz ?? 'UTC'}); last backup ${last?.toISOString() ?? 'none'}`)
  let retryAt = 0
  for (;;) {
    const now = new Date()
    if (now.getTime() >= retryAt && due(cron, last, now, c.tz)) {
      log('backing up')
      if (await backupAll(c, restic, log)) {
        last = now
        log('done')
      } else {
        retryAt = now.getTime() + RETRY_MS
        log(`not everything was backed up; trying again at ${new Date(retryAt).toISOString()}`)
      }
    }
    await Bun.sleep(30_000)
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

async function main(): Promise<void> {
  const log: Log = line => console.error(`backup: ${line}`)
  const file = process.env.WSTACK_BACKUP_CONFIG ?? '/config/backup.json'
  const c = JSON.parse(readFileSync(file, 'utf8')) as Config
  const problems = check(c)
  if (problems.length) {
    for (const p of problems) log(p)
    process.exit(2)
  }
  const restic = resticRunner()
  const [command = 'run', ...args] = process.argv.slice(2)
  const positional = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'))
  try {
    if (command === 'run') await daemon(c, restic, log)
    else if (command === 'now') process.exit((await backupAll(c, restic, log)) ? 0 : 1)
    else if (command === 'snapshots') {
      const target = positional[0] || flag(args, '--volume') ? findTarget(c, positional[0], flag(args, '--volume')) : undefined
      const list = (await listSnapshots(c, restic, target?.tag)).toSorted((a, b) => Date.parse(a.time) - Date.parse(b.time))
      for (const s of list) console.log(`${s.id.slice(0, 8)}  ${new Date(s.time).toISOString().slice(0, 19)}Z  ${(s.tags ?? []).filter(t => t !== TAG).join(',')}`)
    } else if (command === 'restore') {
      const from = flag(args, '--from')
      if (!from || (!positional[0] && !flag(args, '--volume'))) throw new Error('usage: wstack-backup restore <id> --from <latest|date|time|snapshot>  (or --volume shared|post-office)')
      await restore(c, findTarget(c, positional[0], flag(args, '--volume')), from, restic, log)
    } else throw new Error(`no command ${command}: run, now, snapshots, restore`)
  } catch (err) {
    log(String((err as Error).message ?? err))
    process.exit(1)
  }
}

if (import.meta.main) await main()
