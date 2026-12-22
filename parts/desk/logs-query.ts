#!/usr/bin/env bun
/**
 * wstack-logs: asks the office's logs a question, in SQL (ClickHouse's). Only for the agents the
 * chart lets read them (logs.readers), who have the store's address and its read-only password.
 *
 *   wstack-logs "SELECT model, count() FROM responses GROUP BY model"
 *   wstack-logs --json "SELECT ..."     a JSON object per row
 *   wstack-logs                         the tables and views, and their columns
 *   wstack-logs report [name] > x.html  the last weeks as a page of charts, with a name for the office
 */

import { Clickhouse } from '@wstack/logs/clickhouse.ts'
import { answers, page } from '@wstack/logs/report.ts'

const { WSTACK_LOGS_STORE: address, WSTACK_LOGS_STORE_PASSWORD: password } = process.env
if (!address || !password) {
  console.error("this agent doesn't read the office's logs (logs.readers in the chart)")
  process.exit(1)
}
const url = new URL(address)
url.searchParams.set('database', 'wstack')
const store = new Clickhouse({ url: url.href, user: 'reader', password })
const args = process.argv.slice(2)
const json = args[0] === '--json'
if (json) args.shift()
const sql = args.join(' ').trim() || `SELECT table, groupArray(name || ' ' || type) AS columns FROM system.columns WHERE database = 'wstack' GROUP BY table ORDER BY table`
try {
  // Bun.write waits until all of it is out: a page is more than a pipe holds
  await Bun.write(Bun.stdout, args[0] === 'report' ? page(await answers(store, args.slice(1).join(' '))) : await store.run(sql, { default_format: json ? 'JSONEachRow' : 'TSVWithNames' }))
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
}
