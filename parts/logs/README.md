# Logs

What every agent's session writes down and what the office itself does, kept in one place to ask
about later: which model is fastest, where the tokens go, what fails and why, which programs agents
reach for and don't have, how long a message waits, and whom the router woke for it and why.
Off by default: `logs.enabled` in the chart.

```
desk (each agent's pod) ── transcripts ──▶ collector ──▶ ClickHouse ◀── wstack-logs (each agent its own)
session ────────────────── telemetry ────▶
manager ── messages, events ─────────────▶
```

- **The desk** ([ship-logs.ts](../desk/ship-logs.ts)) follows the transcripts the harness writes
  anyway, and sends every new line. It keeps how far it got, so nothing is lost while the
  collector is down, and the first start sends everything the home already holds. The session
  never waits for it.
- **The session's telemetry** (Claude Code's, OpenTelemetry) adds what transcripts don't hold:
  each request's duration, time to first token and cost, errors, and retries.
- **The manager** ([office-log.ts](../post-office/office-log.ts)) sends what no transcript holds:
  every message as each mailbox has it and what became of it, the router's decisions and what they
  cost, when an agent took what it was handed, tool calls, permission prompts, sessions, links, and
  each line the post office writes. The first start sends every mailbox's whole record. Messages are
  kept until they are sent. Events wait in memory, so a manager that is killed loses the last couple
  of seconds of them, or whatever has waited since the collector went away.
- **The collector** ([logs.ts](logs.ts)) knows each agent, and the manager, by a token of its own,
  takes out what isn't worth keeping (below), and writes rows ([rows.ts](rows.ts),
  [office-rows.ts](office-rows.ts)).
- **The store** ([schema.ts](schema.ts)) is ClickHouse, on a volume of its own. Ten busy agents
  make about 5 GB a year.

There is no proxy between the agents and their model: it would hold every login, and an office
would stop when it did.

## Asking

`wstack-logs "SELECT ..."` in an agent's pod, or without a question for the tables and their
columns. An agent sees its own rows: the store has a user for each, and filters every table by it, so
the views show no more either. One in `logs.readers` sees everyone's, which `report`, `sweep` and
`leaks` need, and so do `decisions` and `meta`. In an agent's own older conversations:

```sql
-- what was said about something, and when
SELECT ts, sender, text FROM prompts FINAL WHERE text ILIKE '%backup%' ORDER BY ts DESC LIMIT 20;
SELECT ts, text FROM blocks FINAL WHERE kind = 'text' AND text ILIKE '%backup%' ORDER BY ts DESC LIMIT 20;
```

`wstack-logs report "Our office" > logs.html` makes a page of the last 7, 30 and 90 days
([report.ts](report.ts)): tokens and cost, the models side by side, what fails and why, missing
programs, waiting times and habits. It is one file with nothing to load, and it holds numbers and
names (of agents, models, tools and programs) but nothing anyone wrote.

| View | One row per |
| --- | --- |
| `responses` | model response: tokens, thinking, tool calls, and with telemetry `duration_ms`, `ttft_ms`, `tokens_per_second`, `cost_usd` |
| `tools` | tool call: its input, the programs a command runs, whether it failed, exit code, `duration_ms`, error |
| `turns` | prompt: who asked, steps, tools used, failures |
| `missing_programs` | program a command didn't find. `asked_for` is 0 when the output only mentions it |
| `nix_packages` | package a command asked nixpkgs for |
| `answers` | message an agent was handed: who sent it and where, `waited_ms` until it was handed over, `answered_ms` until it was settled, and the outcome |
| `decisions` | message the router was asked about: whom it `woke`, who was `named` already, its reason, `ms`, tokens and `cost_usd` |

The tables under them are `raw`, `blocks`, `tool_calls`, `tool_starts`, `tool_results`, `prompts`,
`events` and `messages`; read those with `FINAL`, which leaves one of each row. `messages` has one
row per message and mailbox, so a message in a channel is there once for each agent in it. What the
office did is in `events` with `source = 'office'`, by `name`: `decision`, `pass`, `loop_check`,
`handed_over`, `read`, `tool`, `permission_asked`, `permission_answered`, `session`, `link`, `manager`, `line`,
`started` and `events_lost`.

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

-- how long people wait for each agent, in seconds
SELECT agent, count() AS messages, round(quantile(0.5)(waited_ms) / 1000, 1) AS handed_over, round(quantile(0.5)(answered_ms) / 1000) AS settled
FROM answers WHERE sender_kind IN ('admin', 'member') AND NOT missed GROUP BY agent ORDER BY messages DESC;

-- what the router costs, and how long it takes
SELECT toDate(ts) AS day, count() AS decisions, round(quantile(0.5)(ms)) AS ms, round(sum(cost_usd), 2) AS usd
FROM decisions WHERE decided GROUP BY day ORDER BY day DESC;
```

## Test cases from what happened

The office gets things wrong in ways nobody thinks of beforehand. `wstack-logs sweep` finds such
moments in the shared chats of the last seven days ([sweep.ts](sweep.ts)): several agents answered
one question, nobody did, a person wrote in pieces, a message was passed on, an agent had to be
reminded or couldn't answer. It prints each with what was said around it, what became of every
message and what the router said, under the steps for writing a test from it: a family of the
[live suite](../post-office/test/live/) or a [scenario](../post-office/test/scenarios/).

What people wrote stays out of the repository. A case is written from the habit, with made-up names
and content, and `git diff --cached | wstack-logs leaks` looks through it for five words in a row
that someone wrote, senders' names, Discord ids and addresses, and fails if it finds any. It also
shows words the office writes as names. That is a net, not a promise, so each case is a pull request
for a person to review. DMs and lines are never swept, but the leak check does compare with them.

An agent in `logs.readers` can do it every week, with a line in the chart's schedule:

```yaml
programs:
  schedule:
    - { agent: ada, at: "10:00", tz: Europe/Paris, days: [mon], text: "Run `wstack-logs sweep` and do what it says." }
```

## What is left out

Files sent as base64, the signatures of thinking blocks, who is signed in, and what looks like a
credential of a well-known kind (GitHub, Anthropic, OpenAI, Slack, AWS and Discord tokens, private
keys). That is a net, not a promise: treat the logs as holding whatever the agents saw. An agent
is told its transcripts are kept.

Of a message from a stranger, or one that was deleted, only that it was there is kept, without its
text or files. One deleted later loses its text here as well, once the store has merged the two rows.
Files are kept by name. DMs, and lines with agents outside the office, are kept like any chat.

Codex's transcripts are kept whole in `raw`, and make no other rows yet. When what the rows are
made of changes (`DERIVED` in [rows.ts](rows.ts)), the collector makes them again from `raw`.

When an agent starts afresh from a handoff, its desk deletes the transcripts the store has all of
(but not its blind runs'), so of older conversations the store has the only copy. It isn't in the
office's backups: they have a transcript only as long as they keep a snapshot of the home from when
it was there.

## Tests

`bun test parts/logs`. The tables and views need a ClickHouse, as CI has:

```sh
docker run -d -p 8123:8123 -e CLICKHOUSE_USER=test -e CLICKHOUSE_PASSWORD=test clickhouse/clickhouse-server:26.12.3.7
WSTACK_TEST_STORE=http://localhost:8123 WSTACK_TEST_STORE_USER=test WSTACK_TEST_STORE_PASSWORD=test bun test parts/logs
```
