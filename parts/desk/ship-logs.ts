/**
 * Sends the session's transcripts to the office's log collector (parts/logs), when the chart has
 * logs on. The harness writes them itself (Claude Code in ~/.claude/projects, Codex in
 * ~/.codex/sessions), a line at a time; this follows every file from where it last got to, which
 * it keeps in the state folder. So nothing is lost while the collector is down or the agent
 * restarts, and the first run sends what the home already holds. It never touches the session: a
 * failure is a line in the log, and another try later.
 *
 * With handoffs, a session that starts from one has no use for the transcripts before it, and they
 * grow without end (Codex keeps every image in them). So once the collector has them they are
 * deleted (clear), before the new session starts. What the collector doesn't have yet stays until
 * the next time.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { open, readdir, rm, stat } from 'fs/promises'
import { join, relative } from 'path'

export type LogsConfig = { url: string; token: string }

/** Where the logs go, if the chart says so. */
export function logsConfig(env: Record<string, string | undefined> = process.env): LogsConfig | null {
  return env.WSTACK_LOGS_URL && env.WSTACK_LOGS_TOKEN ? { url: env.WSTACK_LOGS_URL.replace(/\/+$/, ''), token: env.WSTACK_LOGS_TOKEN } : null
}

/**
 * Claude Code's own telemetry, to the same place: how long each request took, its first token, its
 * cost, errors and retries, which the transcripts don't hold. Prompts and output aren't in it (they
 * are in the transcripts). An agent whose env sets telemetry up itself keeps its own.
 */
export function claudeTelemetryEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const logs = logsConfig(env)
  if (!logs || env.CLAUDE_CODE_ENABLE_TELEMETRY || env.OTEL_LOGS_EXPORTER) return {}
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${logs.url}/v1/logs`,
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: `Authorization=Bearer ${logs.token}`,
  }
}

const NEWLINE = 10

export type ShipperOptions = LogsConfig & {
  /** The transcripts' folders, by the harness that writes them; keep: clear() leaves them there. */
  folders: { harness: string; dir: string; keep?: boolean }[]
  /** Where it keeps how far it got in each file. */
  stateFile: string
  log(line: string): void
  /** How often it looks for new lines. */
  everyMs?: number
  /** The most it reads at once; a longer line is read whole, up to maxLine. */
  pieceBytes?: number
  maxLine?: number
}

/** The transcripts in a folder, however deep. */
async function transcripts(dir: string): Promise<string[]> {
  const names = await readdir(dir, { recursive: true }).catch(() => [] as string[])
  return names.filter(n => n.endsWith('.jsonl')).map(n => join(dir, n))
}

export class LogShipper {
  private readonly reached: Record<string, number>
  private failing = false
  private wait = 0
  private running: Promise<void> | null = null
  private timer: Timer | null = null
  private stopped = false
  /** Nothing writes the transcripts now, so a line without an end is whole (clear). */
  private still = false

  constructor(private readonly o: ShipperOptions) {
    let kept: Record<string, number> = {}
    try {
      if (existsSync(o.stateFile)) kept = JSON.parse(readFileSync(o.stateFile, 'utf8')) as Record<string, number>
    } catch (e) {
      // sent again from the start: the collector keeps one of each line
      o.log(`logs: ${o.stateFile} could not be read (${e}); sending everything again`)
    }
    this.reached = kept
  }

  start(): void {
    const again = async () => {
      await this.once()
      if (!this.stopped) this.timer = setTimeout(() => void again(), Math.max(this.wait, this.o.everyMs ?? 10_000))
    }
    void again()
  }

  /** A last look before the process ends, for as long as it is given. */
  async stop(ms = 3000): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    await Promise.race([(async () => (await this.running, await this.once()))(), Bun.sleep(ms)])
  }

  /** Sends everything new, one piece at a time. */
  once(): Promise<void> {
    this.running ??= this.pass().finally(() => (this.running = null))
    return this.running
  }

  /**
   * Deletes the transcripts the collector has all of, after sending what is new, for as long as it
   * is given. Only when nothing writes them any more: a line without an end is then the last thing
   * a session wrote before it was killed, and is sent as it is. Only the transcripts themselves go:
   * what else is in their folders (Claude Code's memory, the outputs it saved) stays.
   */
  async clear(ms = 30_000): Promise<void> {
    const sent = (async () => {
      await this.running
      this.still = true
      await this.once()
    })()
    await Promise.race([sent, Bun.sleep(ms)])
    // out of time: the rest is sent while the new session writes
    this.still = false
    let [files, bytes, left] = [0, 0, 0]
    for (const { dir, keep } of this.o.folders) {
      if (keep) continue
      for (const path of await transcripts(dir)) {
        const info = await stat(path).catch(() => null)
        if (!info?.isFile()) continue
        if ((this.reached[path] ?? 0) !== info.size) {
          left++
          continue
        }
        await rm(path, { force: true })
        delete this.reached[path]
        files++
        bytes += info.size
      }
    }
    this.save()
    if (files || left) this.o.log(`logs: deleted ${files} old transcripts (${Math.round(bytes / 1e6)} MB)${left ? `; ${left} stay, which the collector doesn't have all of yet` : ''}`)
  }

  private async pass(): Promise<void> {
    try {
      const there = new Set<string>()
      for (const { harness, dir, keep } of this.o.folders) {
        for (const path of await transcripts(dir)) {
          there.add(path)
          await this.file(harness, dir, path, keep)
        }
      }
      let gone = false
      for (const path of Object.keys(this.reached)) if (!there.has(path)) (delete this.reached[path], (gone = true))
      if (gone) this.save()
      if (this.failing) this.o.log('logs: the collector takes them again')
      this.failing = false
      this.wait = 0
    } catch (e) {
      if (!this.failing) this.o.log(`logs: not sent (${e}); trying again until they are`)
      this.failing = true
      this.wait = Math.min(300_000, Math.max(this.o.everyMs ?? 10_000, this.wait * 2))
    }
  }

  private async file(harness: string, dir: string, path: string, keep = false): Promise<void> {
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) return
    let from = this.reached[path] ?? 0
    // shorter than where it got to: written over, so it is a new file
    if (info.size < from) from = 0
    if (info.size === from) return
    const handle = await open(path, 'r').catch(() => null)
    // deleted since
    if (!handle) return
    try {
      while (from < info.size) {
        const piece = await this.read(handle, from, info.size, this.still && !keep)
        // the rest is a line still being written
        if (!piece) return
        await this.send({ harness, file: relative(dir, path), offset: from, at: Math.round(info.mtimeMs), text: piece.bytes.toString('utf8') })
        from = piece.next
        this.reached[path] = from
        this.save()
      }
    } finally {
      await handle.close()
    }
  }

  /**
   * The whole lines from `from`, without the last newline, and where the next begin; null if there
   * is none yet. whole: a line without an end counts as one.
   */
  private async read(handle: Awaited<ReturnType<typeof open>>, from: number, size: number, whole: boolean): Promise<{ bytes: Buffer; next: number } | null> {
    const max = this.o.maxLine ?? 64 * 1024 * 1024
    for (let want = this.o.pieceBytes ?? 2 * 1024 * 1024; ; want *= 4) {
      const length = Math.min(want, max, size - from)
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, from)
      const read = buffer.subarray(0, bytesRead)
      const end = read.lastIndexOf(NEWLINE)
      if (end >= 0) return { bytes: read.subarray(0, end), next: from + end + 1 }
      if (bytesRead < length || from + length >= size) return whole && bytesRead ? { bytes: read, next: from + bytesRead } : null
      if (length >= max) {
        // no transcript has lines this long; it goes in pieces rather than hold up the rest
        this.o.log(`logs: a line of more than ${max} bytes is sent in parts`)
        return { bytes: read, next: from + length }
      }
    }
  }

  private async send(piece: object): Promise<void> {
    const response = await fetch(`${this.o.url}/lines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.token}` },
      body: JSON.stringify(piece),
      signal: AbortSignal.timeout(120_000),
    })
    if (!response.ok) throw new Error(`the collector answered ${response.status}`)
    await response.arrayBuffer()
  }

  private save(): void {
    // whole or not at all: a half-written one would send everything again
    writeFileSync(`${this.o.stateFile}.new`, JSON.stringify(this.reached))
    renameSync(`${this.o.stateFile}.new`, this.o.stateFile)
  }
}
