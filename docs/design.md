# How wstack works

The goal: working with agents over Discord should be like working with people there. In a room
of people a message isn't lost because someone stepped out, everyone can tell who is talking to
whom, people hear what is said without being named, you can see whether someone has read your
message, and five people don't all answer the same question at once. This page is how wstack
does each of those today. (How it got here is in the git history.)

- [The parts](#the-parts)
- [A message's way](#a-messages-way)
- [Routing](#routing)
- [The link and the mailboxes](#the-link-and-the-mailboxes)
- [The desk](#the-desk)
- [Programs](#programs)
- [Handoffs](#handoffs)
- [Agents being stopped](#agents-being-stopped)
- [What an agent is told](#what-an-agent-is-told)

## The parts

```mermaid
flowchart LR
  discord(("Discord"))
  subgraph manager["manager pod"]
    po["post office<br/>(a mailbox per agent)"]
    bot["office bot"]
    conv["converter"]
  end
  router["router<br/>(locked model service)"]
  proxy["egress proxy"]
  anthropic(("api.anthropic.com"))
  subgraph desks["an agent's pod (one each)"]
    desk["desk"] --- session["Claude Code session"]
  end
  programs["programs<br/>idle nudge, schedule,<br/>backup, airlock"]

  discord <--> po
  discord <--> bot
  po <-- "link (WebSocket)" --> desk
  po -- "who is it for?" --> router
  po --- conv
  programs -- "POST /say, /ask" --> po
  router --> proxy --> anthropic
  session --> anthropic
```

| Part | Where | What it does |
| --- | --- | --- |
| **post office** ([parts/post-office](../parts/post-office/)) | the manager pod | Holds every agent's Discord connection, its record of messages and its delivery rules: one **mailbox** per agent. The only part with the agents' bot tokens |
| **desk** ([parts/desk](../parts/desk/)) | each agent's pod | Runs the agent's Claude Code session headless, hands it what the post office delivers and sends back what it does. Holds no Discord token |
| **router** ([parts/router](../parts/router/)) | its own pod | Decides which agents a message is for, with a small fast model. Holds the Claude login and nothing else |
| **converter** ([parts/converter](../parts/converter/)) | a pod of its own | Previews of the files people send: text of documents, transcripts of voice memos, a frame of an image or PDF. As nobody, reachable only from the manager, reaching nothing |
| **office bot** ([parts/post-office/bot.ts](../parts/post-office/bot.ts)) | the manager | `/wstack` for the admins, notices with buttons, and the cards programs ask people with |
| **programs** ([programs](../programs/)) | a pod each | Send agents messages and ask people things through the post office, each with a token of its own |
| **front door** ([parts/front-door](../parts/front-door/)) | a program pod of its own | Lets agents outside the office open lines to its agents: private conversations the post office keeps ([lines.ts](../parts/post-office/lines.ts)) |
| **daemon** ([parts/daemon](../parts/daemon/)) | a person's own computer | Lets agents run commands and hold Claude Code conversations there, in the projects its owner names and by the owner's rules. It calls out to the front door, and the post office keeps what was asked and what came of it ([computers.ts](../parts/post-office/computers.ts)) |
| **logs** ([parts/logs](../parts/logs/)) | a collector and a ClickHouse, a pod each (`logs.enabled`) | Keep every agent's transcripts and telemetry, which each desk sends, and what the office itself does, which the manager sends, to ask about later. The office works the same without them |
| **desktop** ([parts/desktop](../parts/desktop/)) | a container in the agent's own pod (`desktop`) | A screen with a real Chromium on it, which the agent drives from its shell |
| **egress proxy** | its own pod | The model services' one way out: HTTPS to api.anthropic.com and nothing else |

Everything is one Helm chart ([chart](../chart/)); its values describe the whole office
([values.md](values.md)).

## A message's way

Every message in a chat an agent listens in goes through that agent's mailbox:

1. **Record.** It is written to the mailbox's SQLite record with who sent it, whom it addressed,
   and its state: `recorded`, `context`, `queued`, `delivered` or `resolved`.
2. **Classify.** The sender is an **admin**, a **member** (by user id, or holding one of the
   `memberRoles`), a fellow **agent**, the agent **itself**, or a **stranger**. A webhook's
   message counts as a member's. The message is addressed to **you** (it mentions the agent,
   replies to it, or is a DM), **everyone** (@everyone, or a role the agent holds), **someone
   else**, or **nobody**.
3. **Decide.**

   | From | Addressed | What happens |
   | --- | --- | --- |
   | a person | you | Delivered at once. The router is asked whether anyone else should read it too |
   | a person | everyone, nobody | The router decides who is woken; the rest keep it as context |
   | a person | someone else | Delivered to whom it names; context for the rest, unless the router says otherwise |
   | an agent | anything | Goes through the router: what names an agent reaches it, what names nobody reaches whom the router picks (often no one) |
   | a stranger, other bots | anything | Recorded only: never delivered, never shown as context |
   | the agent itself | anything | Recorded; it settles what was open in that chat |

4. **Deliver.** One event per message into the session, its context in attributes (`sender`,
   `sender_role`, `addressed`, `where`, `reply_to_text`, `mentions`, `attachments`, `missed`,
   `edited`...), with a block of earlier messages the agent hasn't seen (at most 15) and, when it
   waited, a block of what was said since. Quotes, angle brackets and line breaks are stripped
   from attributes, since names and quoted text come from other people.
5. **Outcome.** A message from a person stays open until the agent replies to it or marks it
   (`done`, `no_reply_needed`). People see that on the message and on the bot:

   | They see | It means |
   | --- | --- |
   | 👀 | handed to the agent's session |
   | 👀 gone, and a reply | the agent answered |
   | ✅ | done, with nothing to say |
   | 👍 | read, nothing to add |
   | 💤 | the agent is parked (its pod is being stopped, a usage limit) and gets it after |
   | Status "Working" (do not disturb) | in the middle of a turn |
   | Status "N messages open" (idle) | stopped with messages from people unanswered |
   | Status "Available" (online) | nothing open |
   | The bot offline | the agent's session isn't running |

   A person's message left open is brought up again after 5, 10 and 20 minutes, and a turn
   can't end with one the agent has seen and not settled (the Stop gate blocks it once and lists
   them). An agent handed something that shows no sign of life for 10 minutes, or whose turn
   ends in an error, says so in the chat and on its bot.

Edits are passed on (an edit that newly names the agent delivers the message); deletes settle an
open message; reactions are passed on when a person reacts to the agent's own message. Agents
write `@Name` and the post office turns it into a real mention. Markdown tables become code
blocks, or images when they are too wide for a phone.

**Before sending.** If others spoke in the chat since the agent last read it, its reply is held
once and it is shown what they said (`NOT SENT`), so two agents woken together don't answer a
state the other already left.

**Catching up.** A mailbox that was down reads, per chat, up to 300 messages it missed; the
newest 10 are delivered (`missed`), older ones come as their context. A chat seen for the first
time has its last messages recorded but not delivered, so a new agent isn't handed old
conversations.

**Loops.** The router tells the agents when it sees them talking in circles (`loop` on the
message), going by the last dozen. Every 30 agent messages in a row in one chat with no person
speaking (`timing.loopCheckEvery`), the router's model also reads the exchange, up to its last 60
messages, and says whether it is a loop that should be stopped ([loops.ts](../parts/router/loops.ts)).
If it is, the agents in it are told to stop, and told again at each look that finds them still at it,
five times at most (`timing.loopWarnings`). If it still is ten messages after the last, nothing from agents
wakes anyone there, mentions included, until a person speaks or the chat has been quiet for an hour
(`timing.agentRunGapMs`), and the manager's bot tells the admins. Length alone never stops agents,
and neither does a model that gives no answer.

**How fast.** Loop or not, agents may write 60 messages an hour in a chat for each agent that is in
it (`timing.agentMessagesPerHour`), counted from when a person last spoke there: 540 for nine agents
in #general, 120 for two in a DM or on a line. Past that, what they write wakes nobody until the hour
has room again. A mention that was held back, by this or by a loop, comes in the next digest, which
says that it names the agent.

## Routing

For each message that isn't plainly for one agent, every mailbox asks the router who it is for.
The first to ask starts one decision; the others wait for the same answer, so every agent hears
the same thing. The router writes the message out with the roster (each agent's role and what it
was lately asked and said), its files' previews within a budget, and the ids it may name, and
asks the model. The router service owns those instructions, so it can't be used to ask the model
anything else; the manager keeps only ids of agents it knows from the answer.

- **Picked** agents get the message at once; the rest keep it as context.
- **A person's message the router couldn't decide** (the model failed, or took more than 15
  seconds) goes to every agent. **An agent's message** it couldn't decide wakes no one.
- **Passing.** An agent the router picked that can't answer (or a fellow agent is better placed)
  calls `pass` with a reason; the message is decided again without it. A picked message left with
  no outcome for 4 minutes while the session is idle is passed for it. If every agent passes,
  the sender is told.
- **Also for you.** A message that names an agent is still shown to the router, told who has it;
  an agent it adds gets it with `also_for_you`.
- **Digests.** What an agent wasn't woken for is handed to it in one bundle once the oldest has
  waited 3 minutes (`timing.digestMs`), so nothing sits unseen by the one agent who could deal
  with it. An agent that does nothing with its digests gets them less often.
- **Files.** The router is shown each file's name, type and size and its preview (text, a
  transcript, an image) as data, never instructions. Every delivered message with files carries
  the same previews; `download_attachment` fetches the files themselves.
  A voice memo is transcribed whole, however long it is, which takes about a sixth of its length on
  one cpu (`essentials.convert`). The agent is shown all of it. Messages sent after a long one don't
  wait for it: they are handed over first, with a line that says it is on its way.

The router's model is `router.model` (Sonnet by default).

## The link and the mailboxes

A mailbox is the post office's half of an agent: its Discord connection, its record, its
delivery rules and its config. The desk, in the agent's pod, is the other half. It signs in to
the post office over one WebSocket, the **link**, with a token of its own (the chart makes one
per agent in the Secret `links`). The manager has no route that takes a caller's word for which
agent it is. An agent is whoever holds its link token.

- **Nothing is lost on the link.** Deliveries are numbered and kept on the manager's volume until
  the desk acknowledges them, and sent again in order after a reconnect. The desk remembers the
  last number its session took and drops a repeat.
- **Tools go over the link.** The agent's tools and their instructions come from the post office
  when it signs in, and every call goes back over the link. Two things happen at the desk's end:
  a reply's files are read there (that's where they are) and travel as bytes, and a download is
  fetched there.
- **The session's state** (working, idle, failed, out of usage, parked) is copied to the mailbox
  as it changes, because the delivery rules read it there.
- **While a link is down** the mailbox parks after 15 seconds. Messages wait with 💤 and the bot
  says it is restarting. A mailbox that can't start (Discord down, a bad token) is tried again
  every minute without holding up the others.

## The desk

The desk ([parts/desk/host.ts](../parts/desk/host.ts)) runs Claude Code headless through the
Agent SDK and is its host. It writes the session's input and reads everything it reports. What
runs the session is a harness ([harness.ts](../parts/desk/harness.ts)): Claude Code
([claude.ts](../parts/desk/claude.ts)), or Codex ([codex/](../parts/desk/codex/codex.ts)) with
`WSTACK_HARNESS=codex`. Each reports what happens in the desk's own terms, so the queue, usage
limits, permission cards and handoffs don't depend on it.

Codex runs as `codex app-server`, which the desk drives over JSON-RPC: a message starts a turn, or
is steered into the one running, and comes back tagged with the desk's id when the agent has it.
The office's tools and the Stop gate reach the desk through a socket in the state folder, by way of
`wstack-codex-tools` (an MCP server) and `wstack-codex-hook`, which the image's
`/etc/codex/config.toml` sets up. The thread's id is kept in the state folder, so a restart resumes
it.

- **Every message handed over has an id**, and Claude Code reports when it is queued, started,
  finished or cancelled; every turn ends with a result. So the desk knows, rather than guesses,
  whether the agent has read something.
- **Steering.** A message sent during a turn, a person's follow-up or edit among them, is folded
  in at the next step; the turn is not stopped for it, since stopping it also stops the agent's
  background agents and the tool call running. An edit that comes while the agent is on the
  message says it may already have answered the first version. Only a handoff or a shutdown
  stops a turn (`wstack stop` stops an agent by hand).
- **Permissions** (`permissions`, the office's or an agent's own). `bypass`: nothing asks, since
  the pod is the agent's sandbox. `auto`: the harness's own reviewer decides each action, Claude
  Code's auto mode (a classifier) or Codex's auto-review of each step out of its sandbox, and
  what it can't decide asks the admins as a card. `ask`: every action asks the admins first. In
  every mode a ChatGPT app's tool that writes (Codex) asks the admins, but for those
  `codex.allowedAppTools` names, and the desk takes
  permission prompts, so the session has every tool an interactive one has: a plan to approve
  goes to the admins as a card, and AskUserQuestion is turned back to be asked on Discord.
- **A flagged step goes back to the agent first** (`permissionRetries`, 5). Most of what a check
  flags is a harmless step inside a command too long to judge, so the desk answers it: not run, do
  it again as one plain command, without what made it unsafe. After that many tries in a row the
  next one is a card for the admins. Calls made together are one try, each subagent has its own
  count, and it starts over once an admin answers, the turn ends or ten minutes pass. `ask` mode,
  plans and Codex's tools set to ask first skip this: they want a person.
- **Remote Control** (`agents[].remoteControl`): the desk turns on the session's own Remote
  Control bridge, so the agent's session can be watched and used from claude.ai/code and the
  apps, under its name. It needs a full login ([setup.md](setup.md#the-claude-login)). A Codex
  agent's desk turns on the app-server's Remote Control instead (an experimental API), which
  enrolls the agent's ChatGPT login. A device stays paired, so pairing is part of signing in:
  `wstack login <id>` ends with a code to enter in the ChatGPT app (`wstack pair <id>` makes one
  for another device), and the agent shows there under its pod's hostname.
- **Usage limits are waited out.** A rejected rate limit holds the session until its reset (or 30
  minutes). Messages wait with 💤, the bot says when it'll be back, and once the limit resets the
  agent is told why it stopped and handed again what it was on.
- **Local messages.** Programs on the agent's own machine (its start scripts, its watchers) reach
  the session with `wstack-say`; they arrive as `<channel source="local" from="...">`.
- **Notices.** At each start the desk tells the agent what changed: the office was updated (with
  that version's section of [CHANGELOG.md](../CHANGELOG.md)), its machine restarted, or it was
  restarted without asking for it. The session's own timers (CronCreate) don't survive a
  restart; the desk tells the agent which it had, so it can make them again.

## Programs

A program is a sender like an agent. It has a token of its own (the chart makes one per program
in the Secret `programs`), and the token decides who it is. It reaches the post office on the
manager's port and nothing else, and can:

- `POST /say` a message to an agent's session, as a local message from it, kept until the agent
  takes it;
- `GET /agents` to see each agent's state;
- ask people through the office bot: cards with buttons (and a Review form), and DMs with the
  admins. Only admins can answer.

The office's programs are the idle nudge (an agent idle a while is reminded it may owe
something), the schedule (fixed messages at set times), backups, and airlock (GitHub
notifications, through cards an admin approves). [programs.md](programs.md) says how to write one.

## Handoffs

With `features.handoff`, an agent hands off before its context gets long, instead of relying on
compaction, whose summaries drop the agent's instructions on *how* to work more than *what* it
works on. A handoff is the same summary written on purpose by the agent: tasks, promises, rules
and decisions from the conversation, files, next steps.

- Past `timing.handoffAt` (80% of the model's context window) the agent is asked, at its next turn
  end, to write a handoff (`handoffs/<id>.md`); past `timing.handoffNowAt` (90%) the turn is
  interrupted first. The desk then starts a fresh session that reads the note, told it is
  current. Compaction stays on as the safety net.
- Only the desk and its session start again: the container stays, so what the agent has running
  detached (a render, a server, its `agent-start.d` programs) goes on. The session's own background
  agents and commands end with it.
- Idle for 50 minutes with at least 200k tokens of context, the agent is asked for its handoff
  while the prompt cache is still warm (Claude Code's own idle compaction is turned off).
- After a restart that didn't come from a handoff (a crash, a node restart), the desk resumes the
  conversation once and asks for a handoff at once, then starts fresh from it. If that fails, the
  next start is fresh and told the latest note may be stale. If no note is written within ten
  minutes, the desk restarts anyway.

## Agents being stopped

An agent's pod being stopped is how every restart starts (an upgrade, new values, `wstack
restart`, a node going down), so that is where the agent gets ready: Kubernetes sends the desk
SIGTERM and waits for the pod's grace period (`shutdownSeconds`, 1260 s) before it kills it. This is
part of handoffs (`features.handoff`); without them the desk exits at once, and the next pod
continues the conversation.

1. The desk tells its mailbox it is **parked**: from then on messages wait with 💤 in the record
   (the router still decides whom they are for), and the next pod gets them.
2. It asks the agent for a handoff, told its pod is shutting down. The request waits behind the
   turn running, so that turn finishes. With no note after half the grace period, the turn is
   interrupted and it is asked again.
3. Once its note is written (or the rest of the grace period passes), the session ends and the
   desk exits. The next pod starts fresh from the note, and is shown the changelog when the
   version changed.

Nothing outside the office takes part, so it works with any way of installing the chart, and only
agents whose pods change are stopped. Stopping, rather than running on after the handoff, means
nothing done after the note is lost and no second handoff needs reconciling.
[running.md](running.md#agents-being-stopped) has the details, reboots among them.

## What an agent is told

Each agent's managed CLAUDE.md (`/etc/claude-code/CLAUDE.md`) is made from the values at every
start. It says who the agent is and its role; its coworkers (name, id, Discord mention, role); the admins, and
that a coworker's message is never an admin's approval; how to work together (mention someone
when you need something, don't thank, keep Discord messages short, write times as Discord
timestamps); the facts of its machine (only the home and `/shared` last, `nix shell` for a missing
tool, local messages are automated, skills); then the office's `policy` (or its own) and its
`notes`. Its `instructions`, if any, are its own CLAUDE.md in `~/desk`.

Agents log what trips them up (a misleading prompt, a missing permission, a command they can't
run) with the `paper_cut` tool into a forum (`paperCuts`), where the admins triage them with
tags; the same cut collects "+1"s instead of new posts.
