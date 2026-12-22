#!/usr/bin/env bun
/**
 * wstack-logs: asks the office's logs a question, in SQL (ClickHouse's). Only for the agents the
 * chart lets read them (logs.readers), who have the store's address and its read-only password.
 *
 *   wstack-logs "SELECT model, count() FROM responses GROUP BY model"
 *   wstack-logs --json "SELECT ..."     a JSON object per row
 *   wstack-logs                         the tables and views, and their columns
 */

import { Clickhouse } from '@wstack/logs/clickhouse.ts'

const { WSTACK_LOGS_STORE: url, WSTACK_LOGS_STORE_PASSWORD: password } = process.env
if (!url || !password) {
  console.error("this agent doesn't read the office's logs (logs.readers in the chart)")
  process.exit(1)
}
const args = process.argv.slice(2)
const json = args[0] === '--json'
if (json) args.shift()
const sql = args.join(' ').trim() || `SELECT table, groupArray(name || ' ' || type) AS columns FROM system.columns WHERE database = 'wstack' GROUP BY table ORDER BY table`
try {
  process.stdout.write(await new Clickhouse({ url, user: 'reader', password }).run(sql, { database: 'wstack', default_format: json ? 'JSONEachRow' : 'TSVWithNames' }))
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
}
