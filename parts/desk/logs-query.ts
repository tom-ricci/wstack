#!/usr/bin/env bun
/**
 * wstack-logs: asks the office's logs a question, in SQL (ClickHouse's). Every agent reads its own
 * rows, as a user of its own the store shows nothing else (chart/templates/logs.yaml). The agents
 * the chart lets read everyone's (logs.readers) have the password of the user that may.
 *
 *   wstack-logs "SELECT model, count() FROM responses GROUP BY model"
 *   wstack-logs --json "SELECT ..."     a JSON object per row
 *   wstack-logs                         the tables and views, and their columns
 * and for those who read everyone's:
 *   wstack-logs report [name] > x.html  the last weeks as a page of charts, with a name for the office
 *   wstack-logs sweep [days] [most]     moments in the shared chats worth a test case (7 days, 25 moments), and how to write one
 *   wstack-logs leaks < x               looks in a new case, or a diff that adds one, for anything the office said
 */

import { Clickhouse } from '@wstack/logs/clickhouse.ts'
import { answers, page } from '@wstack/logs/report.ts'
import { addedLines, decisionRows, messageRows, moments, Office, sweepText } from '@wstack/logs/sweep.ts'

const { WSTACK_LOGS_STORE: address, WSTACK_LOGS_STORE_PASSWORD: everyones, WSTACK_LOGS_TOKEN: token, WSTACK_AGENT_ID: id } = process.env
const login = everyones ? { user: 'reader', password: everyones } : id && token ? { user: `agent-${id}`, password: token } : null
if (!address || !login) {
  console.error('this office keeps no logs (logs.enabled in the chart)')
  process.exit(1)
}
const url = new URL(address)
url.searchParams.set('database', 'wstack')
const store = new Clickhouse({ url: url.href, ...login })
const args = process.argv.slice(2)
const json = args[0] === '--json'
if (json) args.shift()
// about the whole office: with one agent's rows they would be wrong, and leaks would miss what others said
if (!everyones && ['report', 'sweep', 'leaks'].includes(args[0] ?? '')) {
  console.error(`wstack-logs ${args[0]} needs everyone's logs, and this agent reads only its own (logs.readers in the chart)`)
  process.exit(1)
}

/** What a new case has of the office's, in words. Fails when something must go. */
async function leaks(): Promise<string> {
  const lines = addedLines(await Bun.stdin.text())
  // what the repository says already is no leak: run in its checkout
  const known = await new Response(Bun.spawn(['git', 'grep', '-hI', '', 'HEAD'], { stderr: 'ignore' }).stdout).text()
  const found = new Office(await messageRows(store), known).check(lines)
  if (found.leaks.length) process.exitCode = 1
  const list = (all: typeof found.leaks) => all.map(l => `  line ${l.line}: ${l.what}: ${l.found}\n`).join('')
  return [
    found.leaks.length ? `These must go:\n${list(found.leaks)}` : `Checked ${lines.length} lines: nothing the office said is in them.\n`,
    found.names.length ? `The office writes these as names. Change them unless they are only words here:\n${list(found.names)}` : '',
  ].join('')
}

async function sweep(): Promise<string> {
  const [days, most] = [Number(args[1] ?? 7), Number(args[2] ?? 25)]
  if (!(days > 0 && most > 0)) throw new Error('wstack-logs sweep [days] [most]: two numbers')
  return sweepText(moments(await messageRows(store, days)), days, most, await decisionRows(store, days))
}

const sql = args.join(' ').trim() || `SELECT table, groupArray(name || ' ' || type) AS columns FROM system.columns WHERE database = 'wstack' GROUP BY table ORDER BY table`
try {
  // Bun.write waits until all of it is out: a page is more than a pipe holds
  const out =
    args[0] === 'report' ? page(await answers(store, args.slice(1).join(' ')))
    : args[0] === 'sweep' ? await sweep()
    : args[0] === 'leaks' ? await leaks()
    : await store.run(sql, { default_format: json ? 'JSONEachRow' : 'TSVWithNames' })
  await Bun.write(Bun.stdout, out)
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
}
