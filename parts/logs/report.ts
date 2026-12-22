/**
 * The logs as a page: `wstack-logs report > logs.html`. One HTML file with everything in it
 * (report.html, with the answers put in), for a browser or an artifact: tokens and cost, speed by
 * model, what fails and why, which programs agents reach for and don't have, how long people wait,
 * and some counts just for fun. It holds numbers and names, and nothing anyone wrote.
 */

import { readFileSync } from 'fs'
import { join } from 'path'
import type { Clickhouse } from './clickhouse.ts'

/** The ranges the page switches between, in days. */
export const RANGES = [7, 30, 90]

/** Claude Code's own stand-in for a response that never came is no model. */
const MODEL = "model NOT IN ('', '<synthetic>')"

/** Why a tool call failed, from its exit code and error: the first that fits. */
const WHY = `multiIf(
  denied != '' OR position(error, 'want to proceed with this tool use') > 0 OR position(error, 'denied') > 0 AND exit_code IS NULL, 'Not allowed, or stopped by someone',
  interrupted OR position(error, 'interrupted') > 0 AND exit_code IS NULL, 'Interrupted',
  length(missing) > 0 OR exit_code = 127, 'A program was missing',
  exit_code IN (124, 137, 143, 144) OR match(error, '(?i)timed out|timeout'), 'Ran out of time, or was killed',
  position(error, 'Blocked: sleep') > 0, 'Waiting with sleep was blocked',
  match(error, '(?i)no such file|not found|does not exist|cannot access'), 'A file or thing was not there',
  match(error, '(?i)permission denied|read-only file system|not permitted'), 'No permission',
  match(error, '(?i)could not resolve|connection refused|ECONNREFUSED|network is unreachable'), 'The network',
  match(error, '(?i)syntax error|unexpected token|SyntaxError|unrecognized option|invalid option|unknown flag|usage:'), 'Wrong syntax or options',
  match(error, '(?i)has not been read|has been modified since|string to replace not found|matches of the string'), 'An edit that did not fit the file',
  match(error, '(?m)^(fatal|error): ') AND match(command, '(^|[^a-z])(git|gh) '), 'Git or GitHub refused',
  match(error, 'Traceback|[A-Za-z]Error: |error TS[0-9]|shellcheck|(?m)^ *error:'), 'A script, test or build broke',
  exit_code IS NOT NULL, 'Failed without saying why',
  'Another error')`

/** A question for each part of the page. $since: the start of the range. */
export const QUESTIONS: Record<string, string> = {
  totals: `SELECT count() AS responses, sum(output_tokens) AS output, sum(input_tokens + cache_read_tokens + cache_write_tokens) AS input, sum(cache_read_tokens) AS cached,
      sum(cost_usd) AS cost, countIf(cost_usd IS NOT NULL) AS priced, quantile(0.5)(tokens_per_second) AS speed, uniqExact(agent) AS agents
    FROM responses WHERE started > $since AND ${MODEL}`,
  calls: 'SELECT count() AS calls, sum(failed) AS failed FROM tools WHERE ts > $since',
  days: `SELECT toString(toDate(started)) AS day, model, sum(output_tokens) AS output FROM responses WHERE started > $since AND ${MODEL} GROUP BY day, model ORDER BY day, model`,
  models: `SELECT model, count() AS responses, sum(output_tokens) AS output, quantile(0.5)(tokens_per_second) AS speed, quantile(0.5)(ttft_ms) AS first_ms, avg(thinking_tokens > 0) AS thinks,
      countIf(tool_calls > 1) / nullIf(countIf(tool_calls > 0), 0) AS parallel, sum(cost_usd) AS cost
    FROM responses WHERE started > $since AND ${MODEL} GROUP BY model ORDER BY output DESC LIMIT 12`,
  agents: `SELECT r.agent AS agent, responses, output, cost, calls, failed / nullIf(calls, 0) AS failing, turns, steps FROM
      (SELECT agent, count() AS responses, sum(output_tokens) AS output, sum(cost_usd) AS cost FROM responses WHERE started > $since AND ${MODEL} GROUP BY agent) AS r
      LEFT JOIN (SELECT agent, count() AS calls, sum(tools.failed) AS failed FROM tools WHERE ts > $since GROUP BY agent) AS c ON c.agent = r.agent
      LEFT JOIN (SELECT agent, count() AS turns, quantile(0.5)(turns.steps) AS steps FROM turns WHERE started > $since GROUP BY agent) AS t ON t.agent = r.agent
    ORDER BY output DESC`,
  missing: 'SELECT program AS name, count() AS times, arraySort(groupUniqArray(agent)) AS agents FROM missing_programs WHERE asked_for AND ts > $since GROUP BY name ORDER BY times DESC, name LIMIT 12',
  // path and lib are parts of nixpkgs, not packages
  packages: `SELECT package AS name, count() AS times, arraySort(groupUniqArray(agent)) AS agents FROM nix_packages WHERE ts > $since AND package NOT IN ('path', 'lib') GROUP BY name ORDER BY times DESC, name LIMIT 12`,
  why: `SELECT ${WHY} AS name, count() AS times, arraySort(groupUniqArray(agent)) AS agents FROM tools WHERE failed AND ts > $since GROUP BY name ORDER BY times DESC, name`,
  tools: `SELECT name, count() AS calls, avg(failed) AS failing, quantile(0.5)(duration_ms) AS p50, quantile(0.95)(duration_ms) AS p95 FROM tools WHERE ts > $since GROUP BY name ORDER BY calls DESC, name LIMIT 10`,
  waits: `SELECT agent, count() AS messages, quantile(0.5)(waited_ms) AS waited, quantile(0.5)(answered_ms) AS answered, quantile(0.9)(answered_ms) AS slow
    FROM answers WHERE ts > $since AND sender_kind IN ('admin', 'member') AND NOT missed GROUP BY agent ORDER BY messages DESC`,
  router: `SELECT count() AS decisions, countIf(NOT decided) AS fallbacks, quantile(0.5)(ms) AS ms, sum(cost_usd) AS cost, countIf(empty(woke)) AS nobody, countIf(loop != '') AS loops FROM decisions WHERE ts > $since`,
  woken: `SELECT arrayJoin(woke) AS name, count() AS times FROM decisions WHERE ts > $since GROUP BY name ORDER BY times DESC, name`,
  habits: `SELECT count() AS commands, countIf(has(programs, 'grep')) AS grep, countIf(has(programs, 'rg')) AS rg, countIf(match(command, '\\\\|\\\\s*(head|tail)\\\\b')) AS cut, countIf(has(programs, 'sleep')) AS sleeps,
      sum(countSubstrings(command, 'git status')) AS statuses, countIf(position(command, 'git commit') > 0) AS commits, countIf(position(command, '|| true') > 0) AS shrugs, countIf(position(command, '/dev/null') > 0) AS hushed,
      quantile(0.5)(length(command)) AS length, max(length(command)) AS longest
    FROM tools WHERE name = 'Bash' AND ts > $since`,
  words: `SELECT count() AS texts, sum(countSubstringsCaseInsensitive(t, 'absolutely right')) AS right, sum(countSubstringsCaseInsensitive(t, 'honest')) AS honest, sum(countSubstringsCaseInsensitive(t, 'sorry')) AS sorry,
      sum(countSubstringsCaseInsensitive(t, 'good catch')) AS catches, sum(countSubstringsCaseInsensitive(t, 'my mistake') + countSubstringsCaseInsensitive(t, 'i was wrong')) AS mistakes, sum(countSubstrings(t, '—')) AS dashes
    FROM (SELECT replaceAll(text, '’', '\\'') AS t FROM blocks FINAL WHERE kind = 'text' AND ts > $since)`,
}

type Row = Record<string, unknown>
export type Answers = { name: string; made: string; ranges: { days: number; answers: Record<string, Row[]> }[] }

/** Asks everything, a range at a time so that the store isn't asked it all at once. */
export async function answers(store: Pick<Clickhouse, 'rows'>, name = '', now = new Date()): Promise<Answers> {
  const ranges: Answers['ranges'] = []
  for (const days of RANGES) {
    const since = `toDateTime64('${new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ')}', 3, 'UTC')`
    const got: Record<string, Row[]> = {}
    for (const [key, sql] of Object.entries(QUESTIONS)) got[key] = await store.rows<Row>(sql.replaceAll('$since', since))
    ranges.push({ days, answers: got })
  }
  return { name, made: now.toISOString(), ranges }
}

/** The page. */
export function page(data: Answers): string {
  // nothing in it can end the script it is in
  const json = JSON.stringify(data).replaceAll('<', '\\u003c')
  return readFileSync(join(import.meta.dir, 'report.html'), 'utf8').replace('"DATA"', () => json)
}
