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
- Prompt injection is **not** assumed solvable; safety comes from structure, not
  from any model following instructions. (Cf. Meta's *Agents Rule of Two*,
  Willison's dual-LLM pattern, DeepMind's CaMeL.)

## Pipeline

```
 source ──► adapter ──► envelope ──► intake agent ◄──chat──► Thomas
 (GitHub)   (code)      (queue)     (quarantined)
                                         │ propose(payload)  ← typed tool, schema-checked
                                         ▼
                                   proposals queue
                                         │
                                         ▼
                                     approver (code) ──renders──► Thomas: accept / deny
                                         │ accept (verified user ID + payload hash)
                                         ▼
                                   approved queue ──► watcher ──► Verity (executor)
```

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
  "content": "<raw untrusted text>"
}
```

GitHub adapter v1:
- Polls the **bot's** notifications (respecting `X-Poll-Interval`), fetches the
  actual comment/review via the API, marks the thread read.
- Repo allowlist: `tom-ricci/*` and `yourpersonalhelperfriend/*`; everything
  else is dropped (anyone can @mention a user on any public repo).
- Skips events authored by the bot itself.
- `edited` is conservative: any sign the comment was edited ⇒ `true`
  (users with write access can edit other people's comments).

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

1. GitHub adapter + envelope queue (no agents yet) — verify provenance on real events.
2. Approver + approved queue + terminal `approve/deny` — test hash binding.
3. Intake agent process + `propose` tool — prove isolation.
4. Discord channel for intake chat + approvals.
5. Executor watcher in Verity's session.
6. More sources.
