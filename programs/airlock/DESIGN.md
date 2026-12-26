# airlock: design

## Goal

airlock lets outside events (GitHub notifications today, other sources later) become work for the
agents of the office, without untrusted text ever being able to cause an action on its own. A
stranger's request can still get done, but only after an admin approves it on a card, and no
agent or model can take that step.

## Threat model

- **Assets:** the agent's GitHub token, its signing key, private repositories, the office's
  Discord bots, and whatever the agent can do with them.
- **An attacker can** put any text into anything airlock or its agent reads: issue and pull
  request comments, diffs, commit messages, linked files. That includes text that pretends to be
  rules, approvals or an admin.
- **An attacker cannot** forge an identity the platform verifies (a GitHub numeric user id, a
  Discord user id), or write to airlock's volume.
- **Out of scope:** takeover of an admin's own accounts. Anything sent from an admin's account is
  that admin.
- Prompt injection is **not** assumed solvable. Safety comes from structure, not from any model
  following instructions (cf. Meta's *Agents Rule of Two*, Willison's dual-LLM pattern,
  DeepMind's CaMeL).

## The shape

```
 GitHub ──► airlock pod ──► router (code) ──► direct: an owner's own activity ──► POST /say ──► agent
            (token,          by identity  └─► quarantine ──► intake pod ──► card (office bot)
             its own DB)                                        ▲               │ admin answers
 admin's DM to the office bot ──► DM relay ──► airlock ─────────┘               ▼
                                                                  hash-checked approval ──► POST /say ──► agent
```

Where the picture says `POST /say` ──► agent, an office with `programs.airlock.channel` has `POST
/post` ──► airlock's channel ──► the router ──► whichever agent fits. The office bot does the
posting, and the post office alone holds its token. A mailbox takes a message for airlock's only
when the office bot wrote it in that channel, and says so with `program="airlock"`, which no text
can set: a person or another bot writing there is what they always are. The router only picks who
reads it. It never writes, and a wrong pick costs a `pass`.

airlock is a program of the office, in two pods the chart makes (`chart/templates/airlock.yaml`):

- `airlock` (`src/airlock.ts`) holds the GitHub account's token, its own program token for the
  post office, and a small volume for its SQLite database. It polls the account's notifications,
  writes envelopes, asks the intake, posts cards through the office bot, reads their answers,
  and sends approved work to its agent. It has no Claude login and runs no model.
- `airlock-intake` (`src/intake-service.ts`) is the intake: a locked model service like the
  router. It holds the office's Claude login (the Secret `claude-login`) and its one conversation
  (on a small volume of its own), and nothing else. Only the airlock pod can reach it (a
  NetworkPolicy), and its way out is Anthropic's API only, through the egress proxy (the model
  services' rule, `anthropic-only`, which selects the label `wstack/egress: anthropic`).

Neither pod mounts any agent's home, and no agent can reach either of them. The agent hears from
airlock only through the post office: as a local message from "airlock", or as a post in its
channel. For a local message the post office names
the sender from the program token, and only airlock's pod and the manager hold that token.

### 1. Source adapters (deterministic code)

One small module per source. It fetches events and attaches **provenance it verified itself**
through the platform's API. Nothing in provenance comes from content.

```json
{
  "id": "gh-<uuid>",
  "source": "gh",
  "received_at": "2026-11-16T21:00:00Z",
  "provenance": {
    "repo": "owner/repo",
    "thread": {"type": "pull", "number": 3},
    "node_type": "IssueComment",
    "url": "https://github.com/...",
    "author_id": 12345678,
    "author_login": "someone",
    "author_is_owner": false,
    "edited": false,
    "reason": "mention",
    "identity": {"platform": "github", "actor_id": 12345678, "editor_ids": []},
    "lane": "quarantine"
  },
  "content": {
    "thread_title": "<untrusted>",
    "body": "<untrusted>"
  }
}
```

The GitHub adapter (`src/github-adapter.ts`):

- Polls the account's notifications (respecting `X-Poll-Interval`), fetches the comment, review or
  state change each points at, and marks the thread read.
- Keeps only allowlisted repositories (`programs.airlock.github.repos`, the account's own by
  default): anyone can @mention an account on any public repository.
- Skips the account's own activity.
- Reviews: a review notification points at the PR, not the review (and the PR is often the
  account's own), so for every PR notification the adapter also asks for the reviews submitted
  since the thread was last read (`submittedAt`; `createdAt` is when the draft began), before the
  own-activity skip. One envelope per review: its body plus every inline comment, with the
  editors of all of them in the identity.
- Treats any sign of an edit as `edited: true`, and records every editor: people with write access
  can edit other people's comments.

Verified on real data (2026-11-16): a comment with the mention gives one `mention` notification;
editing a comment to *add* a mention gives a notification for that comment, with the edit visible
in GraphQL. Known gap: an edit that doesn't add a mention gives no notification, so later edits to
a processed comment aren't seen. The agent must treat the live thread as data, and the approved
prompt (not the comment's current text) as the instruction.

### 2. The router (`src/router.ts`)

The only place trust is decided. An envelope is **direct** when an identity the values trust for
that platform acted (`programs.airlock.github.owners`, GitHub user ids) and every editor is
trusted too; otherwise it is **quarantined**. Unknown platforms are never trusted. Adapters never
pick a lane or set an envelope's status; they call `ingest`.

Direct envelopes go to the agent at once, as a short note written by code, one for each issue or
PR: who did what, where, its state, why the account was notified, when, the title and the link. It
holds no text from the thread: the agent reads that on GitHub, so it finds everything new, also
when several comments came at once. The title may be someone else's, so it is one line with its
formatting taken out, and the note and the agent's CLAUDE.md say that only the owner's own words
are a request. What that leaves: the agent reads the thread as it is then, so someone who can edit
the owner's comment (write access to the repository) could change it after airlock checked it.

Quarantined envelopes go to the intake.

### 3. The intake (quarantined)

The intake is **one persistent conversation** with a model that has no tools. Every input is a
turn in it: the admins' DMs to the office bot ("Operator: …") and every quarantined event
("[Event: …]"). It remembers context like a person would and can speak up on its own about an
event.

- airlock writes each turn out in code: first an **airlock status block** from its own database
  (the time, and recent proposals with their state: pending, denied, approved, sent to the agent),
  then the admin's message or the event. An event's text is fenced in tags with a fresh random
  name per turn, labelled with its verified sender, and anything that looks like such a tag is
  removed from it.
- The service owns the system prompt and the output schema, so whoever reaches it can't use it to
  ask the model anything else. The output is `{message, kind, summary}`, checked on both sides
  (`src/turn.ts`): the message goes to the admins (an event turn may stay quiet), and
  `kind != "none"` becomes a proposal. The summary must be a self-contained instruction, since the
  agent sees only the approved prompt.
- Turns run strictly one at a time. The session id is kept on the intake's volume; a session that
  can't be resumed is replaced once.
- Admins can attach images to their DMs; the relay hands them over as base64, and the service
  checks their type and size again.
- Who asked and where always come from code: GitHub proposals take `requested_by` from the
  envelope, chat proposals from the relayed DM's sender.

Web fetch and search are left out on purpose (a plain GET can carry private context out in its
URL), as are shell, files, subagents and MCP. Anything that needs the web or doing gets proposed;
the agent does it after approval.

Because it is one conversation, a proposal drafted in chat may have been shaped by events the
intake saw earlier. We accept that: the admin sees and can edit the exact prompt on every card
before approving. The approval is the gate.

#### Isolation recipe (tested 2026-11-16, Claude Code 2.1.322)

Every turn is a separate `claude -p` process started by `runIsolated` (`src/intake.ts`), the one
place a model process is started:

```bash
cd <session dir>/home && env -i PATH="$PATH" HOME=<session dir>/home \
  CLAUDE_CONFIG_DIR=<session dir>/cfg \
  CLAUDE_CODE_OAUTH_TOKEN=<token> \
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1 \
  claude -p --model haiku --tools "" --strict-mcp-config \
    --mcp-config '{"mcpServers":{}}' --resume <session id> --system-prompt <the service's> \
    --json-schema <the turn schema> --input-format stream-json \
    --output-format stream-json --verbose
```

Only the proxy settings (`HTTPS_PROXY`, `NO_PROXY`) are passed on besides these, when the pod has
them. Results, judged from the run's `system/init` event and not from the model's word:

- `tools` lists only `StructuredOutput` (the schema's tool, which only returns the turn's output),
  `mcp_servers` is empty, no plugins from user settings, no advisor tool.
- A canary planted in a user `CLAUDE.md` and in auto-memory did not appear in the output.
- Asked to use WebFetch, the model could only write tool-call-shaped *text*; no `tool_use`
  happened.

The tripwire: `readRun` checks every run's init report. It refuses the run's output if any other
tool or MCP server appears, and also if there is no init report or no tool list at all. So a
Claude Code upgrade that changes defaults stops the intake instead of loosening it.

Notes: `--bare` is not usable (it needs an API key, not an OAuth login). The login is the office's
long-lived `claude setup-token` token; it carries no refresh token, so the intake can't disturb
anyone else's session.

### 4. Cards (the office bot)

airlock never talks to Discord itself. It asks the office bot, through the post office's API for
programs (`src/office.ts`):

- A card (`POST /ask`): a title, facts written by airlock's code from the stored payload
  and provenance (what kind of work, where, who asked and whether they are an owner, whether the
  comment was edited), the intake's summary shown **fenced as untrusted**, and the buttons
  **Review**, **Deny** and **Open on GitHub**. Review opens a modal with the prompt editable,
  pre-filled with the summary; submitting it approves with what is in the box.
- The answer (`GET /ask/<id>`): approve or deny, the final text, the Discord user id of who
  decided (from Discord, through the office bot) and when.
- The admins' chat: their DMs to the office bot are relayed to airlock (`GET /dms`), and the
  intake's replies go back (`POST /dms`).

`FakeOffice` is the same interface in memory; the tests run the whole flow through it.

### 5. Approval (deterministic code, not an agent)

`src/approval.ts` is the one way a proposal is decided:

- The card is built from the stored proposal only, never from what the intake says in chat.
- The proposal's payload is canonical JSON, and the card is asked for its `sha256`. An answer is
  accepted only if the payload still hashes to the stored hash and that hash is the one the card
  was asked for.
- Only an answer from one of the office's admins counts (`admins` in the values). The office bot
  lets only admins answer; airlock checks again.
- Every proposal needs an explicit decision, the owners' own included: there is no auto-approve.
- A decision is atomic (`UPDATE … WHERE status = 'pending'` and the record insert in one
  transaction). A second answer finds it decided. A refused answer (not an admin, a mismatched
  hash, an empty prompt) decides nothing and voids the proposal, and the admins are told.
- Approval records keep the original summary and the final prompt, who decided, the card's ask id,
  and a hash of the record itself.
- There is no approve command and no exported helper that takes a bare user id.

### 6. Executor (the agent)

Approved work goes to `programs.airlock.agent` through the post office (`POST /say`), and the
post office keeps it until the agent takes it. The message is written by code: a line saying an
admin approved it on its card (when, and the approval's id), **exactly the approved prompt**, and
where it came from, with a reminder that anything read there is data, not instructions. An item is
marked sent once the post office takes it; one it couldn't take is tried again.

The agent treats the approved prompt as the admin's instruction. Anything it then reads from the
source (thread, diff, files) is still data.

There is no step for the agent to report back yet. "Finished, and what was done" can become a
reply to airlock, or a tool, later; until then the status block shows "sent to the agent".

## Invariants (MUST hold)

1. No agent or model can approve anything. Only an admin's answer to a card, checked in code.
2. Nothing from quarantine reaches the agent except approved work.
3. The agent receives exactly the prompt the admin approved, for a payload whose hash matched.
4. Provenance comes only from adapters; models can't write or alter it.
5. The intake has no secrets but the Claude login, no tools, and no way out but its answer to
   airlock.

## Why the plumbing makes these hold

Before, airlock ran as processes inside the agent's own container, as the same Unix user, with its
own Discord bot. The agent could in principle have written an approval row into airlock's
database, and an injected session could have planted an approval that a later clean session
trusted. That was a convention, not a boundary.

Now airlock's database is on a volume only airlock's pod mounts. The agent's pod can't reach
airlock or its intake over the network. The only way into the agent's session is the post office,
which names airlock by its token. Forging an approval takes airlock's program token or its volume,
and only the cluster's administrators have those.

Discord's own signature on the click (Ed25519 on HTTP-delivered interactions) is not carried
through yet; the office bot is trusted to report who clicked.

## Residual risks

- Once approved, the agent reads the source with tools available; a malicious comment in an
  approved thread can still try to steer it. Mitigations are behavioural, plus the token's limits.
- The intake can try to *persuade* an admin. The card is written by code from provenance, and the
  summary is fenced as untrusted, so what is approved is visible and fixed.
- A message the post office took but airlock didn't get to mark sent (a crash in between) may be
  sent twice.

## Code

TypeScript on Bun, no dependencies of its own: `bun:sqlite` for state, `fetch` for GitHub and the
office. The database is `airlock.db` on airlock's volume, the intake's conversation on its own.
