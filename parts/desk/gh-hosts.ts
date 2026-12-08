#!/usr/bin/env bun
/**
 * Makes the agent's own GitHub token the active github.com account in gh's hosts.yml, and keeps
 * every other account and host already there (a login of a person's that an agent was given, say),
 * which `gh auth switch --user` can still pick.
 *
 *   bun gh-hosts.ts HOSTS_FILE LOGIN TOKEN_FILE
 *
 * A file gh can't have written (not YAML, or not a map) is moved aside to HOSTS_FILE.bad rather
 * than lost, and a new one is written.
 */

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'fs'

type Hosts = Record<string, unknown>
type Host = { users?: Record<string, unknown>; [key: string]: unknown }

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** hosts.yml's text with `login` signed in to github.com by `token`, as the active account. */
export function withToken(text: string | null, login: string, token: string): { text: string; unreadable: boolean } {
  let hosts: Hosts = {}
  let unreadable = false
  if (text !== null && text.trim() !== '') {
    try {
      const parsed = Bun.YAML.parse(text)
      if (isMap(parsed)) hosts = parsed
      else unreadable = true
    } catch {
      unreadable = true
    }
  }
  const host: Host = isMap(hosts['github.com']) ? (hosts['github.com'] as Host) : {}
  const users = isMap(host.users) ? host.users : {}
  const own = isMap(users[login]) ? users[login] : {}
  hosts['github.com'] = {
    ...host,
    users: { ...users, [login]: { ...own, oauth_token: token } },
    git_protocol: host.git_protocol ?? 'https',
    user: login,
    oauth_token: token,
  }
  return { text: Bun.YAML.stringify(hosts, null, 4) + '\n', unreadable }
}

if (import.meta.main) {
  const [file, login, tokenFile] = process.argv.slice(2)
  if (!file || !login || !tokenFile) {
    console.error('usage: gh-hosts.ts HOSTS_FILE LOGIN TOKEN_FILE')
    process.exit(2)
  }
  const token = readFileSync(tokenFile, 'utf8').trim()
  const { text, unreadable } = withToken(existsSync(file) ? readFileSync(file, 'utf8') : null, login, token)
  if (unreadable) {
    renameSync(file, `${file}.bad`)
    console.error(`gh: ${file} could not be read, so it is now ${file}.bad and a new one was written`)
  }
  writeFileSync(file, text, { mode: 0o600 })
  chmodSync(file, 0o600)
}
