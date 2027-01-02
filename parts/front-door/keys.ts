/**
 * The front door's keys, in one SQLite file (by hash), and the keys a host hands in through a file
 * (a Secret, which can come from sops). A key is a caller's (its name is who the caller is on its
 * lines) or a computer's (its name is the computer's). The two are apart: neither kind does what the
 * other does, and a caller and a computer may have the same name. Nothing in here talks to the
 * network.
 */

import { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { COMPUTER_KEY, KEY, NAME, type KeyInfo, type KeyKind } from './protocol.ts'

const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** n characters of the alphabet, uniformly (rejection sampling, so no letter is likelier). */
export function randomString(alphabet: string, n: number): string {
  const limit = 256 - (256 % alphabet.length)
  let out = ''
  while (out.length < n) {
    for (const byte of randomBytes(n * 2)) {
      if (byte < limit && out.length < n) out += alphabet[byte % alphabet.length]
    }
  }
  return out
}

const FORMAT: Record<KeyKind, RegExp> = { caller: KEY, computer: COMPUTER_KEY }
const PREFIX: Record<KeyKind, string> = { caller: 'sbk_', computer: 'wck_' }
/** The table each kind made here is in. */
const TABLE: Record<KeyKind, string> = { caller: 'keys', computer: 'computer_keys' }

export const newKey = (kind: KeyKind = 'caller') => `${PREFIX[kind]}${randomString(ALPHANUM, 40)}`
export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')

/** A key from the host's keys file, not made here. */
export type FileKey = { name: string; hash: string; kind?: KeyKind }

/**
 * Reads a keys file: [{ name, key }] or [{ name, hash }]. A plain key is hashed here and never kept.
 * A computer's key says what it is by its own start; its hash can't, so that needs kind: "computer".
 */
export function readKeysFile(path: string): FileKey[] {
  const entries = JSON.parse(readFileSync(path, 'utf8')) as { name: string; key?: string; hash?: string; kind?: string }[]
  if (!Array.isArray(entries)) throw new Error('keys file: a JSON list of { name, key } or { name, hash } is needed')
  return entries.map(e => {
    if (!NAME.test(e.name ?? '')) throw new Error(`keys file: bad name ${JSON.stringify(e.name)}`)
    if (e.kind !== undefined && e.kind !== 'caller' && e.kind !== 'computer') throw new Error(`keys file: ${e.name}: kind is caller or computer`)
    const kind: KeyKind = e.kind ?? (e.key && COMPUTER_KEY.test(e.key) ? 'computer' : 'caller')
    const hash = e.hash && /^[0-9a-f]{64}$/.test(e.hash) ? e.hash : e.key && FORMAT[kind].test(e.key) ? hashKey(e.key) : undefined
    if (!hash) throw new Error(`keys file: ${e.name} has no valid key or hash`)
    return { name: e.name, hash, kind }
  })
}

/**
 * Reads the keys files, and again whenever one changes (the kubelet puts a changed Secret or
 * ConfigMap in the pod within a minute or two). At the start a bad file is an error; later the keys
 * from before stay until it is right again. Returns what looks at them once more, for the timer.
 */
export function followKeysFiles(paths: string[], keys: Keys, log: (line: string) => void): () => void {
  const read = () => paths.map(p => readFileSync(p, 'utf8')).join('\0')
  let last = read()
  keys.setFileKeys(paths.flatMap(readKeysFile))
  return () => {
    try {
      const now = read()
      if (now === last) return
      last = now
      const all = paths.flatMap(readKeysFile)
      keys.setFileKeys(all)
      log(`the keys files changed: ${all.length} keys from them now`)
    } catch (e) {
      log(`the keys files changed, but can't be used, so the keys from before stay: ${e instanceof Error ? e.message : e}`)
    }
  }
}

const kindOf = (key: FileKey): KeyKind => key.kind ?? 'caller'

type KeyRow = { hash: string; name: string; created: string }

export class Keys {
  readonly db: Database
  private fileKeys = new Map<string, FileKey>()

  constructor(path: string, fileKeys: FileKey[] = []) {
    this.db = new Database(path, { create: true, strict: true })
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    for (const table of Object.values(TABLE)) this.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (hash TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created TEXT NOT NULL)`)
    this.setFileKeys(fileKeys)
  }

  /** The keys the host hands in now, in place of the ones before: one no longer among them is revoked. */
  setFileKeys(fileKeys: FileKey[]): void {
    this.fileKeys = new Map(fileKeys.map(key => [key.hash, key]))
  }

  /** Whose a key of this kind is, or null for an unknown or revoked one. */
  whoIs(key: string, kind: KeyKind = 'caller'): string | null {
    // a hash can be of anything, a key made wrong (sbk_ and nothing after it) too
    if (!FORMAT[kind].test(key)) return null
    return this.whoHas(hashKey(key), kind)
  }

  /** The same by a key's hash, for what was handed out on a key (oauth.ts). */
  whoHas(hash: string, kind: KeyKind = 'caller'): string | null {
    const file = this.fileKeys.get(hash)
    if (file) return kindOf(file) === kind ? file.name : null
    return (this.db.query(`SELECT name FROM ${TABLE[kind]} WHERE hash = ?`).get(hash) as { name: string } | null)?.name ?? null
  }

  /** Makes a key and returns it: the only time it is ever seen. Names are unique among their kind. */
  add(name: string, kind: KeyKind = 'caller', now = new Date()): string {
    if (!NAME.test(name)) throw new Error('a name is letters, digits, spaces and . · @ ( ) + - _, up to 60')
    if (this.taken(name, kind)) throw new Error(`${name} has a key already: revoke it first`)
    const key = newKey(kind)
    this.db.query(`INSERT INTO ${TABLE[kind]} (hash, name, created) VALUES (?, ?, ?)`).run(hashKey(key), name, now.toISOString())
    return key
  }

  private inFile(name: string, kind: KeyKind): boolean {
    return [...this.fileKeys.values()].some(k => k.name === name && kindOf(k) === kind)
  }

  taken(name: string, kind: KeyKind = 'caller'): boolean {
    return this.inFile(name, kind) || this.db.query(`SELECT 1 FROM ${TABLE[kind]} WHERE name = ?`).get(name) !== null
  }

  /** Revokes a key made here. A file key goes only by taking it out of its file. */
  revoke(name: string, kind: KeyKind = 'caller'): 'revoked' | 'file' | 'unknown' {
    if (this.inFile(name, kind)) return 'file'
    return this.db.query(`DELETE FROM ${TABLE[kind]} WHERE name = ?`).run(name).changes > 0 ? 'revoked' : 'unknown'
  }

  list(): KeyInfo[] {
    const fromFile: KeyInfo[] = [...this.fileKeys.values()].map(k => ({ name: k.name, kind: kindOf(k), created: '', source: 'file' }))
    const made = (['caller', 'computer'] as const).flatMap(kind =>
      (this.db.query(`SELECT * FROM ${TABLE[kind]} ORDER BY created`).all() as KeyRow[]).map((k): KeyInfo => ({ name: k.name, kind, created: k.created, source: 'api' })),
    )
    return [...fromFile, ...made]
  }
}
