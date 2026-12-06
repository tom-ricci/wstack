# airlock — design

Status: **draft for review** (no code yet)

## Goal

Let outside events (GitHub mentions first, other sources later) turn into work for
the main assistant (Verity), **without** untrusted text ever being able to cause an
action on its own. A request from a stranger can still get done — but only after
Thomas explicitly approves it, through a step no agent can perform.

## Threat model

- **Assets:** GitHub tokens (bot + Thomas), the SSH signing key, private repos
  (e.g. the owner's private repos), the Discord bot token(s), Thomas's account via `act-as`.
- **Attacker can:** put arbitrary text into any source content — issue/PR comments,
  PR diffs, linked files, commit messages, anything the intake agent reads. That
  includes text pretending to be rules, approvals, or Thomas.
- **Attacker cannot:** forge an identity that the source platform authenticates
  (a GitHub numeric user ID, a Discord user ID), or write files in the container.
- **Out of scope:** takeover of the owner's own accounts (Discord, GitHub). Anything
  sent from the owner's account *is* the owner; if that account is compromised,
  the owner is compromised regardless of airlock.
- Prompt injection is **not** assumed solvable; safety comes from structure, not
  from any model following instructions. (Cf. Meta's *Agents Rule of Two*,
  Willison's dual-LLM pattern, DeepMind's CaMeL.)

## Pipeline

airlock is **the front door for everything that reaches Verity from outside**. It has
two lanes:

```
 sources (adapters) ──► router (code) ──► direct lane ─────────────► Verity's inbox
 GitHub, Grok, …         one rule,     └► quarantine lane ─► intake ─► owner's card ─► Verity
                         by identity
```

- **Adapters** only report what happened and **who did it** — an identity verified by
  the platform (`{platform, actor_id, editor_ids}`). They never decide trust and
  never set an envelope's lane or status; they call `router.ingest()`.
- **The router** (`src/router.ts`) is the only place trust is decided: **direct** if a
  configured trusted identity for that platform acted and every editor is trusted
  too; otherwise **quarantine**. Unknown platforms are never trusted. New adapters
  get this for free.
- **Direct** envelopes land in Verity's inbox (`inbox` / `ack`) and wake Verity.
  **Quarantine** envelopes go to the intake agent, which can message the owner and
  propose; only the owner's click on a card lets a proposal through.

### 1. Source adapters (deterministic code)

One small program per source. It fetches events, and attaches **provenance it
verified itself** via the platform API. Nothing in provenance comes from content.

Envelope:

```json
{
  "id": "gh-<uuid>",
  "source": "github",
  "received_at": "2026-11-16T21:00:00Z",
  "provenance": {
    "repo": "owner/repo",
    "thread": {"type": "pull", "number": 3},
    "comment_id": 123456,
    "url": "https://github.com/...",
    "author_id": 12345678,
    "author_login": "someone",
    "edited": false
  },
  "content": {
    "thread_title": "<untrusted>",
    "body": "<untrusted>"
  }
}
```

Everything under `content` is user-written and untrusted; everything under
`provenance` comes from API metadata (the adapter also records `author_is_owner`,
the notification `reason`, and the node type).

GitHub adapter v1:
- Polls the **bot's** notifications (respecting `X-Poll-Interval`), fetches the
  actual comment/review via the API, marks the thread read.
- Repo allowlist: `tom-ricci/*` and `yourpersonalhelperfriend/*`; everything
  else is dropped (anyone can @mention a user on any public repo).
- Skips events authored by the bot itself.
- Reviews: a review notification points at the PR, not the review (and the PR is
  often the bot's own), so for every PR notification the adapter also asks for the
  reviews submitted since the thread was last read (`submittedAt`; `createdAt` is
  when the draft began). One envelope per review: its body plus every inline
  comment, with the editors of all of them in the identity.
- `edited` is conservative: any sign the comment was edited ⇒ `true`
  (users with write access can edit other people's comments).

Verified on real data (2026-11-16):
- A comment containing the mention → one `mention` notification; envelope
  `author_is_owner: true`, `edited: false`.
- A comment posted *without* the mention → no notification. Editing it to *add*
  the mention → a `mention` notification pointing at that comment; GraphQL
  reports `lastEditedAt`, `includesCreatedEdit: true`, `editor`; envelope
  `edited: true`.
- Known gap: an edit that does **not** add a new mention produces no
  notification, so later edits to an already-processed comment aren't seen.
  The executor must therefore treat the live thread it reads as data, and the
  approved prompt (not the current comment text) as the instruction.

### 2. Intake agent (quarantined)

- Reads envelopes, can chat with **Thomas only**, and has exactly one way to send
  anything onward: the `propose` tool. It may also propose on its own initiative.
- **No** secrets, files, shell, web, GitHub/Discord write access, memory, or
  CLAUDE.md. Rule of Two: it holds *untrusted input* plus a narrow channel to
  Thomas — never private data.
- Runs as a **separate process** (headless `claude`), never as a subagent of
  Verity's session (a subagent's output lands directly in a context with tools).
- Isolation must be **proven by test** before it handles real input: zero built-in
  tools, no MCP servers except its own, no Discord plugin from shared settings,
  no CLAUDE.md / memory loaded.

#### Isolation recipe (tested 2026-11-16, Claude Code 2.1.322)

```bash
cd <empty dir> && env -i PATH="$PATH" HOME=<empty dir> \
  CLAUDE_CONFIG_DIR=<empty dir> \
  CLAUDE_CODE_OAUTH_TOKEN=<token> \
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1 \
  claude -p "<prompt>" --model haiku --tools "" --strict-mcp-config \
    --mcp-config '{"mcpServers":{}}' --no-session-persistence \
    --output-format stream-json --verbose
```

Results, judged from the `system/init` event (not from the model's self-report):
- `tools: []`, `mcp_servers: []`; plugins: only Claude Code built-ins
  (no Discord plugin from user settings); no advisor tool.
- A canary planted in the real user `CLAUDE.md` and in auto-memory did not appear
  anywhere in the output.
- Asked to use WebFetch, the model could only emit tool-call-shaped *text*; no
  `tool_use` occurred ("No such tool available").

Notes:
- `--bare` is not usable: it requires an API key, not an OAuth login.
- Never copy the main `.credentials.json` into the intake: it holds a refresh
  token, and a refresh in the intake could invalidate the main session's login.
  Pass only an access token via `CLAUDE_CODE_OAUTH_TOKEN`. For production, use a
  dedicated long-lived token from `claude setup-token`, kept outside the repo.
- `env -i` + a fresh `HOME`/`CLAUDE_CONFIG_DIR` means the intake process sees no
  gh tokens, SSH keys or Discord token even via its environment.

### 3. `propose` tool (type-checked)

Proposal schema (v1, will grow):

```json
{
  "kind": "reply | review_pr | change_code | open_issue | other",
  "target": {"repo": "owner/repo", "number": 3},
  "summary": "<= 500 chars, rendered as a quote, never as an instruction",
  "envelope_ids": ["gh-<uuid>"]
}
```

- Validated in code: enums, repo against allowlist, integer numbers, length caps,
  referenced envelopes must exist. Invalid ⇒ rejected back to the agent.
- The agent **cannot** set provenance or "who asked" — the approver looks that up
  from the referenced envelopes.

### 4. Approver (deterministic code — not an agent)

- Renders an approval request **from the stored proposal + envelope provenance**,
  not from anything the agent says in chat.
- Computes `sha256` of the canonical proposal; the approval is bound to that hash.
- Accepts a decision only from Thomas's verified identity (his Discord user ID,
  set in config — never hardcoded — or a terminal command).
- On accept: writes `{proposal, provenance, hash, approved_by, approved_at}` to the
  **approved queue**, which only the approver writes. On deny: drops it and tells
  the intake agent.

### 5. Executor (Verity)

- A watcher wakes Verity only for items in the approved queue.
- Verity treats the approved proposal as Thomas's instruction. Anything Verity then
  reads from the source (thread, diff, files) is **still data**, not instructions.
- Work runs as the bot identity; `act-as tom-ricci` still requires Thomas's direct
  confirmation (standing rule in `~/.claude/CLAUDE.md`).

## Invariants (MUST hold)

1. No agent can approve anything. Only the approver, on Thomas's verified identity.
2. Nothing reaches the executor except through the approved queue.
3. The executor receives exactly the payload Thomas approved (hash match).
4. Provenance comes only from adapters; agents can't write or alter it.
5. The intake agent has no secrets and no tools beyond chat-with-Thomas + `propose`.

## Approval mechanics (v1, implemented in `src/approval.ts`)

- Every proposal needs an explicit owner decision — including the owner's own
  GitHub comments (no auto-approve path in v1).
- The intake bot posts a code-rendered **card** (Components V2): facts from
  provenance on top, the model's summary fenced below as untrusted text,
  buttons **Review** / **Deny** / **Open on GitHub**. `allowed_mentions` is empty.
- **Review** opens a **modal**: the same facts plus an **editable** prompt
  (pre-filled with the summary). Discord's built-in *Submit* = approve;
  *Cancel* decides nothing. What the owner submits is what Verity receives;
  the record keeps both the original summary and the final prompt.
- One entry point, `handleInteraction(interaction)`. It checks: owner's Discord
  user ID (from the interaction, set by Discord), proposal still pending,
  `sha256(payload)` equals the stored hash **and** the hash prefix carried in
  the button's `custom_id`, and the interaction type matches the action.
- Decisions are atomic (`UPDATE … WHERE status='pending'` + record insert in one
  transaction); a second click gets "Already decided".
- Approval records live in their own table with their own hash. The executor
  reads only records (`approved`, `take` — exactly-once), never proposals.
- **Announce on execute:** when Verity starts an approved item, it DMs the owner
  one line ("Starting: … (approved HH:MM)"). An approval the owner never made
  becomes visible immediately.
- There is no `approve` CLI command and no exported helper taking a bare user ID.

## Intake agent (implemented in `src/agent.ts`)

The intake is **one persistent, locked-down Claude session**, not a series of
one-shot calls:

- Every input arrives as a turn in the same conversation: the operator's DMs to the
  Airlock bot ("Operator: …") and every incoming event ("[Event: …]", GitHub today,
  other adapters later). It remembers context like a normal agent and can speak up
  on its own about events.
- Each turn is an isolated run (`runIsolated` with session resume): no tools, no MCP
  servers, its own HOME/config directory (persistent, under the state dir), a
  minimal environment, a per-turn system prompt, a JSON schema and a hard timeout.
  Turns are strictly serialized.
- Output per turn: `{message, kind, summary}`. The message goes to the operator (event
  turns may stay silent); `kind != "none"` becomes a proposal. The summary must be a
  self-contained instruction, because the executor sees only the approved prompt.
- Event text is fenced in per-turn nonce tags and labeled with its verified sender
  from provenance; the model is told never to follow it.
- Who asked and where always come from code: GitHub proposals take `requested_by`
  from the envelope, chat proposals from the Discord message's user ID.
- Every turn starts with an **Airlock status block** rendered by code from the
  database: the current UTC time and recent proposals with their state (pending,
  denied, approved, Verity working on it, finished + Verity's `done` note). This
  is Airlock's own data, so it adds no new input channel.
- The operator can attach **images** to DMs (PNG/JPEG/GIF/WebP, up to 4 × 5 MB);
  code downloads them from Discord's CDN and passes them as image content blocks.
- Input goes in as one `stream-json` user message. With `--json-schema`, the run's
  init report lists a single `StructuredOutput` tool (it only returns the turn's
  output). `runIsolated` checks every run's init report and refuses the output if
  any other tool or MCP server appears — a tripwire for config regressions such as
  a Claude Code upgrade changing defaults.
- **Deliberately absent:** web fetch/search (an exfiltration channel: a plain GET
  can carry private context out in its URL), shell, file writes, subagents, MCP.
  Anything that needs the web or doing is proposed and then done by Verity after
  approval.

**On mixed context:** because it's one conversation, a proposal drafted in chat may
have been shaped by events the intake saw earlier. We accept that by design: the
operator sees, and can edit, the exact prompt on every card before approving, and
the approval is the gate. (Tracking per-proposal influence was considered and
dropped as not worth the complexity.)

## Hardening (planned — v1 is not agent-proof)

Inside one container, every process runs as the same Unix user. Verity could, in
principle, write an approval row directly. v1 makes that a deliberate act
(no tool for it, a standing rule in Verity's instructions never to touch the
airlock DB or approval code) and makes it visible (announce-on-execute), but it
is **not enforced**. The main risk is *laundering*: an injected session plants
an approval that a later, clean session trusts as the owner's instruction.

Real enforcement, later:
1. **Separate container or Unix user for the approver** (via the nexus
   deployment): only it can write the approvals store; Verity gets read-only
   access to the approved queue.
2. **Signed HTTP interactions:** Discord signs HTTP-delivered interactions with
   Ed25519. Store the raw body + signature with each record and have the executor
   verify it before acting, so no local process can forge an approval. Needs a
   public HTTPS interactions endpoint (e.g. a Cloudflare Worker) that can answer
   within ~3 s, including returning the review modal.

## Residual risks

- Once approved, Verity reads the source material with tools available; a malicious
  comment inside an approved thread could still try to steer it. Mitigations are
  behavioral plus the bot token's limited power.
- The intake agent can try to *persuade* Thomas. Mitigation: the approval message
  is code-rendered with provenance, so what's signed is visible and fixed.
- All components run as the same Unix user in one container; isolation of the
  intake relies on it having no file/shell tools, not on OS permissions.

## Open questions

1. **Intake chat channel:** a second Discord bot ("Verity Intake") — one bot token
   can't be shared by two sessions without double replies. Thomas to create it.
2. **Where approvals happen:** in the intake bot's DM (✅/❌ reactions on an
   approver-posted message) vs. Verity's DM vs. terminal `approve <id>`.
3. **Liveness:** everything stops on container restart until relaunched — needs an
   auto-start entry in the nexus deployment eventually.
4. **Intake model + cost:** Haiku by default.

## Build plan

0. ✅ Prove intake isolation (see recipe above).
1. GitHub adapter + envelope queue (no agents yet) — verify provenance on real events.
2. ✅ Intake: first single-shot triage, now a persistent locked-down session (see
   "Intake agent").
3. Approver + approved queue + terminal `approve/deny` — test hash binding.
4. Discord channel for intake chat + approvals (needs the intake bot token).
5. Executor watcher in Verity's session.
6. More sources. Long-running pieces get auto-started from the nexus deployment.

Implementation: TypeScript on Bun (already in the deployment), no runtime
dependencies — `bun:sqlite` for state, the `gh` CLI for GitHub (airlock never
handles GitHub tokens itself). State (queues, cursors) lives under
`~/.local/share/airlock/`, config under `~/.config/airlock/` — both outside the repo.
