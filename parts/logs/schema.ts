/**
 * The store's tables and views (ClickHouse). Every table keeps one row per key, the last one
 * written (ReplacingMergeTree), so what is sent twice is there once; the views read them with
 * FINAL, which is what makes that true at once. A new column goes in as an ALTER at the end.
 *
 *   raw            every line of every transcript, whole (without base64 and credentials: clean.ts)
 *   blocks         each part of a response: text, thinking or a tool call
 *   tool_calls     what a tool was called with    tool_results  what came back
 *   prompts        everything put in front of an agent, and who said it
 *   messages       every message on Discord and the lines, once per agent whose mailbox has it, and
 *                  what became of it there
 *   events         what happened, by source: api_request, api_error, compactions and hooks from the
 *                  harness's telemetry and the transcript; from the office (post-office/office-log.ts)
 *                  decision, pass, handed_over, read, tool, permission_asked, session, link, line...
 * and to ask questions of:
 *   responses      one row per model response: tokens, speed, cost, thinking
 *   tools          one row per tool call, with its result and how long it took
 *   missing_programs, nix_packages   what agents reached for and didn't have
 *   turns          one row per prompt: steps, tools, failures, how long
 *   answers        one row per message an agent was handed: how long it waited, and for its outcome
 *   decisions      one row per message the router was asked about: whom it woke, why, what it cost
 */

const table = (name: string, columns: string, key: string, written = 'written DateTime DEFAULT now()') =>
  `CREATE TABLE IF NOT EXISTS wstack.${name} (${columns}, ${written}) ENGINE = ReplacingMergeTree(written) ORDER BY (${key})`

const low = 'LowCardinality(String)'
const ts = "ts DateTime64(3, 'UTC')"
const base = `agent ${low}, session String, ${ts}, subagent String`
const count = 'UInt64'

export const SCHEMA: string[] = [
  'CREATE DATABASE IF NOT EXISTS wstack',
  `CREATE TABLE IF NOT EXISTS wstack.meta (key String, value String, written DateTime64(3) DEFAULT now64(3)) ENGINE = ReplacingMergeTree(written) ORDER BY key`,
  // the line's own hash is in the key: a file that was written over keeps both versions
  table('raw', `agent ${low}, harness ${low}, file String, offset UInt64, ${ts}, type ${low}, session String, line String CODEC(ZSTD(6))`, 'agent, file, offset, cityHash64(line)'),
  table(
    'blocks',
    `${base}, message_id String, uuid String, request_id String, kind ${low}, text String CODEC(ZSTD(3)), model ${low}, requested_model ${low}, effort ${low}, speed ${low}, service_tier ${low},
     stop_reason ${low}, version ${low}, cwd ${low}, skill ${low}, error String, input_tokens ${count}, output_tokens ${count}, thinking_tokens ${count}, cache_read_tokens ${count},
     cache_write_tokens ${count}, cache_write_1h_tokens ${count}, web_searches UInt32, web_fetches UInt32, thinking_ms ${count}, tool_input_ms ${count}`,
    'agent, message_id, uuid',
  ),
  table(
    'tool_calls',
    `${base}, tool_id String, message_id String, name ${low}, mcp_server ${low}, input String CODEC(ZSTD(3)), command String CODEC(ZSTD(3)), programs Array(${low}), nix_packages Array(${low}),
     description String, background UInt8`,
    'agent, tool_id',
  ),
  table('tool_starts', `agent ${low}, tool_id String, ${ts}`, 'agent, tool_id'),
  table(
    'tool_results',
    `${base}, tool_id String, prompt_id String, is_error UInt8, exit_code Nullable(Int32), interrupted UInt8, denied ${low}, decision ${low}, decision_by ${low}, chars ${count}, error String CODEC(ZSTD(3)),
     missing Array(${low})`,
    'agent, tool_id',
  ),
  table(
    'prompts',
    `${base}, uuid String, prompt_id String, source ${low}, origin ${low}, hidden UInt8, channel ${low}, chat_id String, message_id String, sender ${low}, sender_role ${low}, images UInt16, text String CODEC(ZSTD(3))`,
    'agent, uuid',
  ),
  table('events', `agent ${low}, session String, ${ts}, source ${low}, name ${low}, id String, attrs Map(${low}, String)`, 'agent, source, name, id'),
  // a message changes several times in a second, so this one's written is in ms
  table(
    'messages',
    `agent ${low}, message_id String, ${ts}, chat_id String, chat ${low}, chat_kind ${low}, parent ${low}, sender_id String, sender ${low}, sender_kind ${low}, addressed ${low}, text String CODEC(ZSTD(3)),
     reply_to String, files Array(String), edited Nullable(DateTime64(3, 'UTC')), state ${low}, handed_over Nullable(DateTime64(3, 'UTC')), outcome ${low}, settled Nullable(DateTime64(3, 'UTC')),
     missed UInt8, reminders UInt16, shown UInt8, deleted UInt8`,
    'message_id, agent',
    "written DateTime64(3, 'UTC') DEFAULT now64(3)",
  ),

  // usage is the whole response's on each of its blocks, so it is taken once (max), not added up.
  // A speed only when the output took long enough to time
  `CREATE OR REPLACE VIEW wstack.responses AS
   SELECT b.*, r.duration_ms, r.ttft_ms, r.cost_usd,
     if(r.duration_ms - r.ttft_ms >= 200, b.output_tokens / (r.duration_ms - r.ttft_ms) * 1000, NULL) AS tokens_per_second
   FROM (
     SELECT agent, message_id, any(session) AS session, any(subagent) AS subagent, min(ts) AS started, max(ts) AS ended, any(request_id) AS request_id, any(model) AS model,
       any(requested_model) AS requested_model, any(effort) AS effort, any(speed) AS speed, any(version) AS version, any(cwd) AS cwd, any(skill) AS skill, max(stop_reason) AS stop_reason, max(error) AS error,
       max(input_tokens) AS input_tokens, max(output_tokens) AS output_tokens, max(thinking_tokens) AS thinking_tokens, max(cache_read_tokens) AS cache_read_tokens,
       max(cache_write_tokens) AS cache_write_tokens, max(web_searches) AS web_searches, max(web_fetches) AS web_fetches, sum(thinking_ms) AS thinking_ms,
       countIf(kind = 'tool_use') AS tool_calls, sumIf(length(text), kind = 'text') AS text_chars
     FROM wstack.blocks FINAL GROUP BY agent, message_id
   ) AS b
   LEFT JOIN (
     SELECT agent, attrs['request_id'] AS request_id, max(toFloat64OrNull(attrs['duration_ms'])) AS duration_ms, max(toFloat64OrNull(attrs['ttft_ms'])) AS ttft_ms,
       max(toFloat64OrNull(attrs['cost_usd'])) AS cost_usd
     FROM wstack.events FINAL WHERE name LIKE '%api_request' AND attrs['request_id'] != '' GROUP BY agent, request_id
   ) AS r ON r.agent = b.agent AND r.request_id = b.request_id
   SETTINGS join_use_nulls = 1`,
  // from when it started (or was asked for, where the transcript doesn't say) to its result
  `CREATE OR REPLACE VIEW wstack.tools AS
   SELECT c.agent AS agent, c.session AS session, c.subagent AS subagent, c.ts AS ts, c.tool_id AS tool_id, c.message_id AS message_id, r.prompt_id AS prompt_id, c.name AS name, c.mcp_server AS mcp_server,
     c.command AS command, c.programs AS programs, c.nix_packages AS nix_packages, c.description AS description, c.background AS background, c.input AS input,
     r.tool_id != '' AS finished, r.is_error AS failed, r.exit_code AS exit_code, r.interrupted AS interrupted, r.denied AS denied, r.decision AS decision, r.decision_by AS decision_by,
     r.chars AS result_chars, r.error AS error, r.missing AS missing, if(r.tool_id = '', NULL, greatest(0, dateDiff('millisecond', if(s.tool_id = '', c.ts, s.ts), r.ts))) AS duration_ms
   FROM (SELECT * FROM wstack.tool_calls FINAL) AS c
   LEFT JOIN (SELECT * FROM wstack.tool_results FINAL) AS r ON r.agent = c.agent AND r.tool_id = c.tool_id
   LEFT JOIN (SELECT * FROM wstack.tool_starts FINAL) AS s ON s.agent = c.agent AND s.tool_id = c.tool_id`,
  // asked_for: the command names it, so it isn't an old message in a file the agent was reading
  `CREATE OR REPLACE VIEW wstack.missing_programs AS
   SELECT ts, agent, session, arrayJoin(missing) AS program, has(programs, program) OR position(command, program) > 0 AS asked_for, command, tool_id FROM wstack.tools WHERE name = 'Bash'`,
  `CREATE OR REPLACE VIEW wstack.nix_packages AS
   SELECT ts, agent, session, arrayJoin(nix_packages) AS package, failed, command, tool_id FROM wstack.tools WHERE name = 'Bash'`,
  // steps: the responses that called tools, and the one that ended the turn
  `CREATE OR REPLACE VIEW wstack.turns AS
   SELECT p.agent AS agent, p.session AS session, p.prompt_id AS prompt_id, p.started AS started, p.sender AS sender, p.sender_role AS sender_role, p.channel AS channel, p.text AS text,
     ifNull(t.steps, 0) + 1 AS steps, t.tools AS tools, t.failed AS failed, t.ended AS last_tool, t.used AS used
   FROM (SELECT agent, prompt_id, any(session) AS session, min(ts) AS started, argMin(sender, ts) AS sender, argMin(sender_role, ts) AS sender_role, argMin(channel, ts) AS channel, argMin(text, ts) AS text
     FROM wstack.prompts FINAL WHERE hidden = 0 AND prompt_id != '' GROUP BY agent, prompt_id) AS p
   LEFT JOIN (SELECT agent, prompt_id, uniqExact(message_id) AS steps, count() AS tools, sum(failed) AS failed, max(ts) AS ended, groupUniqArray(name) AS used
     FROM wstack.tools WHERE prompt_id != '' GROUP BY agent, prompt_id) AS t ON t.agent = p.agent AND t.prompt_id = p.prompt_id`,
  `CREATE OR REPLACE VIEW wstack.answers AS
   SELECT agent, message_id, ts, chat, chat_kind, sender, sender_kind, addressed, outcome, dateDiff('millisecond', ts, handed_over) AS waited_ms, dateDiff('millisecond', ts, settled) AS answered_ms,
     missed, reminders, text
   FROM wstack.messages FINAL WHERE handed_over IS NOT NULL AND sender_kind != 'self'`,
  `CREATE OR REPLACE VIEW wstack.decisions AS
   SELECT ts, attrs['message_id'] AS message_id, attrs['by'] = 'model' AS decided, arrayFilter(a -> a != '', splitByChar(' ', attrs['woke'])) AS woke,
     arrayFilter(a -> a != '', splitByChar(' ', attrs['named'])) AS named, attrs['reason'] AS reason, attrs['reading'] AS reading, attrs['loop'] AS loop, toUInt32OrZero(attrs['ms']) AS ms,
     attrs['model'] AS model, toUInt64OrZero(attrs['input_tokens']) AS input_tokens, toUInt64OrZero(attrs['output_tokens']) AS output_tokens, toUInt64OrZero(attrs['cache_read_tokens']) AS cache_read_tokens,
     toFloat64OrZero(attrs['cost_usd']) AS cost_usd
   FROM wstack.events FINAL WHERE source = 'office' AND name = 'decision'`,
]
