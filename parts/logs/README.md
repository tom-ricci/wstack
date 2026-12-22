# Logs

What every agent's session writes down, kept in one place to ask about later: which model is
fastest, where the tokens go, what fails and why, which programs agents reach for and don't have.
Off by default: `logs.enabled` in the chart.

```
desk (each agent's pod) ── transcripts ──▶ collector ──▶ ClickHouse ◀── wstack-logs (logs.readers)
session ────────────────── telemetry ────▶
```

- **The desk** ([ship-logs.ts](../desk/ship-logs.ts)) follows the transcripts the harness writes
  anyway, and sends every new line. It keeps how far it got, so nothing is lost while the
  collector is down, and the first start sends everything the home already holds. The session
  never waits for it.
- **The session's telemetry** (Claude Code's, OpenTelemetry) adds what transcripts don't hold:
  each request's duration, time to first token and cost, errors, and retries.
- **The collector** ([logs.ts](logs.ts)) knows each agent by a token of its own, takes out what
  isn't worth keeping (below), and writes rows ([rows.ts](rows.ts)).
- **The store** ([schema.ts](schema.ts)) is ClickHouse, on a volume of its own. Ten busy agents
  make about 5 GB a year.

There is no proxy between the agents and their model: it would hold every login, and an office
would stop when it did.

## Asking

`wstack-logs "SELECT ..."` in the pod of an agent in `logs.readers`, or without a question for
the tables and their columns.

| View | One row per |
| --- | --- |
| `responses` | model response: tokens, thinking, tool calls, and with telemetry `duration_ms`, `ttft_ms`, `tokens_per_second`, `cost_usd` |
| `tools` | tool call: its input, the programs a command runs, whether it failed, exit code, `duration_ms`, error |
| `turns` | prompt: who asked, steps, tools used, failures |
| `missing_programs` | program a command didn't find. `asked_for` is 0 when the output only mentions it |
| `nix_packages` | package a command asked nixpkgs for |

The tables under them are `raw`, `blocks`, `tool_calls`, `tool_starts`, `tool_results`, `prompts`
and `events`; read those with `FINAL`, which leaves one of each row.

```sql
-- speed and cost by model, this week
SELECT model, count() AS responses, round(quantile(0.5)(tokens_per_second)) AS speed,
       round(quantile(0.5)(ttft_ms)) AS first_token_ms, round(sum(cost_usd), 2) AS usd
FROM responses WHERE started > now() - INTERVAL 7 DAY GROUP BY model ORDER BY responses DESC;

-- what to bake into the agents' image
SELECT program, uniqExact(agent) AS agents, count() AS times
FROM missing_programs WHERE asked_for GROUP BY program ORDER BY times DESC;

-- how often each tool fails, and how long it takes
SELECT name, count() AS calls, round(avg(failed), 3) AS failed, quantile(0.95)(duration_ms) AS p95_ms
FROM tools GROUP BY name ORDER BY calls DESC;
```

## What is left out

Files sent as base64, the signatures of thinking blocks, who is signed in, and what looks like a
credential of a well-known kind (GitHub, Anthropic, OpenAI, Slack, AWS and Discord tokens, private
keys). That is a net, not a promise: treat the logs as holding whatever the agents saw. An agent
is told its transcripts are kept.

Codex's transcripts are kept whole in `raw`, and make no other rows yet. When what the rows are
made of changes (`DERIVED` in [rows.ts](rows.ts)), the collector makes them again from `raw`.

The store isn't in the office's backups; the transcripts it is made from are, with the homes.

## Tests

`bun test parts/logs`. The tables and views need a ClickHouse, as CI has:

```sh
docker run -d -p 8123:8123 -e CLICKHOUSE_USER=test -e CLICKHOUSE_PASSWORD=test clickhouse/clickhouse-server:26.12.3.7
WSTACK_TEST_STORE=http://localhost:8123 WSTACK_TEST_STORE_USER=test WSTACK_TEST_STORE_PASSWORD=test bun test parts/logs
```
