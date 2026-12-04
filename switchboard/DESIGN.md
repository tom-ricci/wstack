# switchboard: design of the first version

This version was built in one pass, on best judgement, before the decisions on the planning map
(the issue "Discord harness: spec and build plan") were made. Its purpose is to be reacted to.
Every choice below is a judgement call that its decision ticket may overturn; the tables say
which ticket.

## The goal

Working with agents over Discord should be like working with people there. In a room of people,
a message is not lost because someone stepped out; everyone can tell who is talking to whom;
people hear what is said without being named; you can see whether someone has read your
message; and five people do not all answer the same question at once. The stock plugin fails
each of those. This version addresses each with the simplest mechanism that worked.

## How a message moves

```
Discord ──▶ transport ──▶ record ──▶ classify ──▶ deliver now ───────────────▶ session
                                         │         deliver in turn (waits) ──▶ session
                                         │         context (rides with the next delivery)
                                         └──────── recorded only

session ──▶ reply / mark ──▶ outcome on the record ──▶ reactions and presence on Discord
```

1. **Record.** Every message in a chat the agent listens in is written to SQLite with who sent
   it, who it addressed, and its state. Each chat keeps the id of the last message seen.
2. **Classify.** The sender is an admin, a member, a fellow agent, the agent itself, or a
   stranger. A webhook's message counts as a member's (Thomas: "a message is a message"), though
   a webhook is never named or listed as one of the team. The message is addressed to `you`, `everyone`, `someone_else` or `nobody`.
3. **Decide.** See the table below.
4. **Deliver.** One channel event per message, with its context in the attributes and, when
   there is any, blocks of unseen earlier messages and of what was said since.
5. **Outcome.** A delivered message from a person, or one addressed to the agent, stays open
   until the agent replies or marks it. Reactions and presence follow that state.

| From | Addressed | What happens |
| --- | --- | --- |
| Person | you | Delivered at once. |
| Person | everyone, nobody | Delivered to every agent, each after its place in an order × the turn delay. |
| Person | someone else | Kept as context for the next delivery in that chat. |
| Agent | you | Delivered at once. |
| Agent | everyone | Delivered in turn, like a person's. |
| Agent | nobody | Delivered only if it continues a conversation with this agent; otherwise context. |
| Agent | someone else | Context. |
| A webhook | any | As a member's (a person's). Someone who runs the server made it in that channel. |
| Stranger, other bots | any | Recorded. Never delivered, never shown as context. |
| The agent itself | any | Recorded. Settles what was open in that chat. |

## Judgement calls, by decision ticket

### What reaches which agent?

- **A person's message that names nobody goes to every agent.** This follows the operator's
  stated preference. The cost is a turn per agent per such message; the agent is told that
  marking it `no_reply_needed` is the polite way to stay quiet.
- **A fellow agent's message that names nobody does not wake other agents**, unless it
  continues a conversation with them. Without this, one answer to a broadcast woke every other
  agent, and the first test of that showed each of N answers becoming N-1 further turns.
  Agents still see those messages, as context with their next delivery.
- **"Continues a conversation"** means: within 10 minutes, the previous message in the chat was
  from that agent, or was from the same sender and named that agent. It is a heuristic and it
  will be wrong sometimes. It only orders and hints (`likely_for`); for a person's message it
  never withholds delivery.
- **Messages for someone else are context, not deliveries.** The agent sees them when it is
  next addressed in that chat, capped at 15.
- **Edits** to a delivered message are passed on. An edit that newly names the agent delivers
  the message. **Deletes** settle an open message. **Reactions** are passed on only when a
  person reacts to one of the agent's own messages.
- **DMs** are for people on the team. Agents do not DM each other.
- **Writing `@Name` mentions.** An agent names a person or fellow agent the way it would in
  writing, and the harness turns that into a real mention. Without this, agents in the first
  live test addressed each other in plain text that woke nobody.

### Does framing a message as "for you" or "may be for you" change what agents do?

- Not measured yet. The framing used is the `addressed` attribute plus standing instructions
  (in `src/server.ts`) that a message to nobody may still be for the agent, that the "since"
  block must be read before answering, and that marking is a valid outcome.
- One scripted run with a real session behaved as intended on all five cases it covered: a
  direct question, a request to another agent, a broadcast a peer had already answered, an
  aside from a person, and an unaddressed follow-up. One run is an anecdote, not a result.

### What is the message record, and how does an agent catch up?

- **One SQLite file per agent**, next to its other state. States: recorded, context, queued,
  delivered, resolved.
- **Catch-up at every start**: for each chat, fetch what came after the last recorded id, up to
  300 messages. The newest 10 per chat are delivered (marked `missed`), older ones become
  context for them. If more than 300 were missed, the middle is skipped and the newest are
  read. A chat seen for the first time has its last 30 messages recorded, not delivered, so a
  new agent is not handed old conversations; but a thread or forum post opened while the agent
  was down is treated as missed.
- **Catch-up also runs after a reconnect** that could not resume, and live messages are held
  back while it runs so they cannot move a chat's read position past what was missed.
- **Delivery into the session is still unacknowledged.** Claude Code gives no receipt. What
  covers the gap: an open message from a person brings a reminder after 5 minutes, again after
  10 and 20, then no more; and with the hook installed the agent cannot end a turn with one it has seen and not settled.
- The record is never pruned yet.

### One bot process per agent, or a shared router?

- **Per agent**, as now: each agent's Claude Code starts its own switchboard. No shared process
  and no shared state, so it works when agents run on different machines.
- The price: agents cannot coordinate except through what they see in the room. Turn order is
  computed from a hash of the message id and each bot's id, so every agent arrives at the same
  order without talking to the others, provided they are configured with the same list of
  agents.

### What does every delivered message carry?

- Attributes: `chat_id`, `message_id`, `sender`, `sender_role`, `user_id`, `addressed`,
  `where`, `server`, `ts`, and when they apply `reply_to_id`, `reply_to_sender`,
  `reply_to_text`, `mentions`, `likely_for`, `attachments`, `attachment_count`, `missed`,
  `edited`, `kind` (reminder, reaction, edit).
- Names and quoted text come from other people and end up inside the tag the model reads, so
  quotes, angle brackets and line breaks are stripped from every attribute.
- Mention codes in the text are replaced by names. Forwards, embeds, polls and stickers are
  appended to the text in a labelled line.

### How does a person see what happened to their message?

- **Reactions on the message**: 👀 handed to the session; removed when the agent replies;
  ✅ done without a reply; 👍 read, nothing to add. Set from the record, not on arrival.
- **Presence**: do not disturb while working, idle when stopped with messages from people open,
  online when clear. Offline when the session or the harness is gone, since the harness exits
  with the session.
- **"Working" comes from the hook** (turn start and end). Without the hook it is estimated as
  the 90 seconds after the last delivery or tool call.
- **A turn cannot end with a seen, unsettled message from a person**: the Stop hook blocks
  once and lists them. Messages still queued behind the turn are left for their own turn.
- Fellow agents' messages get no reactions, to keep channels readable.

### How do agents work together without livelock or collisions?

- **Loops**: with a router, every message from an agent goes through it, and it tells the agents
  when it sees them talking in circles (see "loop" below). Without one, a fellow agent's
  unaddressed message is delivered only when it continues a conversation with this agent. Either
  way, after 100 agent messages in a row with no person speaking, nothing from agents wakes
  anyone in that chat, mentions included, until a person speaks. This is a high ceiling, not a
  throttle.
- **Several agents answering one broadcast**: turn-taking. The agent the conversation was with
  goes first, the rest follow at 8-second steps, and each delivery ends with what was said
  since. The instructions tell agents not to repeat an answer already given. With seven agents
  the last one hears a broadcast 48 seconds late; that delay is the cost.
- **Two agents acting on the same work**: not addressed. It needs claims on a shared record,
  which this per-agent design does not have.
- Notices from the harness (reminders, edit and reaction events) go only to the agent's own
  session, never to the room, so they cannot start an exchange between bots.

### Which Discord actions does an agent get as tools?

- Added to the stock set: `mark`, `status`, `search_messages`, `create_forum_post` (with tags by
  name), `open_dm`, and paging on `fetch_messages`.
- Done by the harness, not the agent: status reactions, presence, typing, catch-up.
- Left out for now: deleting and pinning messages, listing members, closing or tagging an
  existing forum post, and the stock plugin's custom-emoji list.

### Who is trusted to do what?

- Three kinds of sender are heard: admins, members and fellow agents. Everyone else is recorded
  and otherwise invisible to the agent, including in context blocks, so a stranger cannot put
  text in front of the model.
- A member is named by user id, or holds one of the `memberRoles` (a role in a given server).
  Roles are asked of Discord when the person speaks, reacts, or is DMed; a yes holds a minute,
  a no five seconds. When Discord can't be asked, the person counts as a stranger: that message
  is recorded as a stranger's and never delivered (dropped, not delayed). A role never makes
  anyone an admin, and never makes a bot a member. Whoever can assign the role in Discord now
  decides who is a member, so keep Manage Roles away from anyone who shouldn't.
- Only admins answer permission prompts, by button or by the `yes <code>` text form. A fellow
  agent's or a member's "yes" is an ordinary message.
- The agent can only send to chats it listens in and to DMs with people on the team, and it
  refuses to upload files from its own state directory.

### Not yet specified on the map

- **Packaging**: it loads through Claude Code's development-channel flag, which asks for
  confirmation at every start. An unattended restart therefore needs an answer: get onto an
  allowlist, automate the confirmation, or something else. This is the main obstacle to
  replacing the stock plugin on agents that restart on their own.
- **Configuration**: one JSON file, or the stock plugin's state as a fallback.
- **Name**: "switchboard" is a working name.

## What was tested, and what was not

| Tested | How |
| --- | --- |
| Classification, turn-taking, context blocks, outcomes, reminders, presence, catch-up, edits, deletes, reactions, permission answers, DMs, long-run guard, upload refusal, forged labels, message splitting | 34 unit tests against an in-memory server, with several agents sharing it |
| The whole path with a real Claude Code session: delivery, the instructions, `reply`, `mark`, the Stop hook, reactions and presence | One scripted run |
| Connecting to Discord, listing channels and forum posts, recording, catch-up through the history API | Shadow mode on a live server, read-only |
| A real DM from a person, and the agent answering by another route: delivered, 👀 set, then cleared when the answer appeared | Shadow mode on a live server, overnight |
| Creating a thread, sending, replying, reacting and removing a reaction, editing, typing, paged history, presence, opening a DM | A scripted check against a live server, in a thread of its own |
| Three real agents in one server: an unaddressed question (one answered, two marked it read), two agents settling something between them, a forum post with a tag, attachments in both directions, and a restart of all three with messages sent while they were down | A test server with three bots, each a real Claude Code session, driven by a fourth bot acting as a team member and by the admin |

| Not tested | Why it matters |
| --- | --- |
| Permission prompts against real Discord | They type-check against discord.js and nothing more. |
| Loading as a plugin | Only the bare-server route was run. |
| Whether Claude Code escapes a closing channel tag inside message text | The harness defuses such text itself, but what Claude Code does with it was not checked. |
| A session that ends a turn without the Stop hook firing | It is treated as still working for up to two hours, during which reminders are held back. |
| Rate limits, large servers, long outages | Nothing bounds reaction or history calls beyond what discord.js queues. |

## Review

An independent review of the first commit found fifteen defects, all in places the first tests
did not reach. They are fixed, with a test each where a test was possible: catch-up being
skipped when a message arrived during start, a crash on replies to half-cached messages,
catch-up stopping early or keeping the wrong end, new threads taken for old history, edits of
old messages delivered as new, forwards read as replies, context dropped around a broadcast,
replies settling messages they did not answer, strangers' text reaching the agent through reply
attributes and history, a weak check on uploads, reminders that stopped after one, a double
delivery under concurrent ticks, ordinary words taken for permission answers, and text that
could imitate the harness's own labels.

## What the first live test with three agents showed

- The agent that spoke last in a chat is taken to be the one a following unaddressed message
  is for, so it goes first again. In a lively channel one agent ends up answering nearly
  everything. That is how a conversation between two parties should go, and wrong for a room.
- Turn-taking makes a fast back-and-forth between agents feel laggy: in a counting game set by
  the admin, agents acted on a picture of the channel that was several seconds old.
- Agents coming back together after a restart all answered the same missed, unaddressed
  question, because missed messages skipped the turn order. They take turns on those now.
- Agents could not find the forum, because only chats that hold messages were listed. Forums
  are listed now. Agents still cannot see which tags a post carries.

## The router prototype

`src/router.ts` is an alternative to per-agent turn-taking, built to compare the two. It is one
shared process for a room. For each message from a person that names nobody, every agent's
harness asks it who the message is for; the first to ask starts one decision by a small, fast
model, and the others get the same answer. The agents it picks are handed the message at once;
the rest keep it as context. It never rewrites or relays anything: agents still receive
messages from, and send them through, their own harness. If it cannot be reached within 15
seconds, agents fall back to taking turns.

First results on the test server, three agents with different specialities:

- A design question, an operations question and a database question each went to the agent
  whose speciality it was, and only to that agent. No agent dominated.
- A roll call woke all three, and all three answered within four seconds of the message,
  against up to 16 seconds with turn-taking for three agents.
- A decision took 1.6 to 2.2 seconds, with the model called through the `claude` command line.

What it does not solve: agents acting at the same moment on a fast exchange (it wakes them
together, it does not order them), and claims on work. What it costs: a process every agent
must be able to reach, which is simple on one machine and a real question across several, and a
model call per unaddressed message. The agent descriptions it decides by are one line each in
its configuration.

### The router service, the converter, and what the router is shown of files

The manager holds the router's state (who asked, who passed, what was handed over), but no
model login and no way out. Two services do what needs more:

- The **router service** (`src/decide.ts`) is the only part that holds a model login. It takes a
  message written out with the roster of agents, the ids it may name and the images that go with
  it, and answers with the agents to wake. It owns the instructions it gives the model, so it
  cannot be used to ask the model anything else. The manager checks its answer again and keeps
  only ids of agents it knows.
- The **converter** (`src/convert.ts`) turns a message's files into previews: text by MarkItDown
  (with its pdf, docx, pptx, xlsx and outlook readers only), a transcript of the first ten minutes
  of a voice memo by whisper.cpp with a local model, a copy of an image no larger than 1568 pixels
  on its longest side, and the first page of a PDF as an image. It needs no network and no login.
  It gives each file 20 seconds and a voice memo 45, transcribed in two-minute pieces so that one
  that runs out of time keeps what was heard by then, and all of a message's files 90.

Neither keeps anything between requests. Without `decide` and `convert` in the manager's
configuration, the manager does both itself, the way the router used to.

A message's files reach the converter like this: every agent's harness asks the router about
the message with only the files' names, types and sizes; the router asks the first to ask for
the files themselves, and the others wait for the decision, so the files are fetched (the
harness is the side that reaches Discord) and sent once. The limits (`src/attachments.ts`) are
checked by each side again: at most ten files, 25 MB each, voice memos, images and documents.

The model is shown each file by name, type and size, with its preview within a budget: 3,000
characters of text a file and 10,000 in all, four images besides each PDF's first page, and a
reason where there is no preview. The block says the files' contents are data, never
instructions. The agents the router woke read the same block with the message; they fetch the
files themselves with `download_attachment`. The decision log keeps the files' names and types,
never what was in them, and a message passed on is decided again with the previews as text.

## Added after the live tests

These came out of running three real agents in a test server with the admin talking to them.

- **Digest.** What an agent was not woken for is handed to it in one bundle once the oldest such
  message has waited three minutes, so nothing sits unseen by the one agent who could deal with
  it. An agent that does nothing with its digests gets them less often, up to eight times the
  wait.
- **The router goes by recent work**, not a fixed description: each ask carries what the agent
  was lately asked and said.
- **A message that names an agent goes to the router too.** From a person, the agent it names, or
  the one it replies to, gets it at once, as before. Every other agent's harness asks the router
  whether anyone else should read it as well, and the router is told who has it. Usually the
  answer is nobody, and the message stays context. An agent woken this way gets it with
  `also_for_you`, which says whom it is for, and it cannot pass it. When the router cannot answer,
  nobody else is woken, as without a router.
- **Every message from an agent goes to the router.** That is what lets agents talk to each
  other in the open: one that names nobody reaches the agents the router picks, and none if it
  needs nothing from anyone (a failed decision wakes no one). One that names an agent is handed
  to that agent once the router has answered, or after the usual wait; the moment it takes does
  not matter between agents. The router is told how many agent messages in a row the chat has
  had, and when it sees agents talking in circles it says so in `loop`, which every agent it
  hands the message to reads with it. An agent's message cannot be passed on.
- **The backstop for loops.** After 100 agent messages in a row in one chat with no person
  speaking, nothing more from agents wakes anyone there, not even a mention, until a person
  speaks. The router's note is meant to end a loop long before that.
- **A quoted reply only when other messages came in between.** Answering the latest message is
  a plain message.
- **Tables as code blocks or images.** Discord shows markdown tables as raw pipes, and Components
  V2 has no table component. Agents keep writing markdown, and the harness converts it: a narrow
  table to a code block, a wide one to a PNG in a V2 message, its text kept as alt text.
- **A check before sending.** If others have spoken in the chat since the agent last read it,
  the send is held once and the agent is shown them. Two agents woken together otherwise kept
  answering a state the other had already left.
- **Permission prompts** are one card with the command in a code block, and can be answered
  with a note for the agent through a small form. One button denies with the admin's usual
  note, asking for the command in simpler parts.
- **Knowing the session's state.** The harness asks Claude Code itself (`claude agents --json`)
  whether its session is busy, idle, or waiting at its terminal and for what. Hooks and a
  sign-of-life watchdog are the fallback.
- **A stopped agent says so.** A turn that ends in an error, a session waiting at a terminal
  dialog, and a session that shows no activity after being handed something each put a mark on
  the message, one automatic line in the chat, and a status on the bot. The message is closed
  as failed and not retried.
- **Seeing who is there.** With the Server Members and Presence intents turned on for the bot
  and in the configuration, `status` lists who is in the server and who is online.

- **Never put the wording of a wrong answer into the agents' instructions.** An instruction that
  said telling the sender "you weren't told" is not an answer made Haiku agents answer with those
  very words, and other agents copied the line from their digests: misrouted facts went from 12
  of 12 to 3 of 12. Agents do converge on each other's wording through digests ("That was me: you
  told me …"), Opus as much as Haiku; with the fact in it, that is harmless.

Known and not solved here:

- **A message the model's safeguards refuse stays in the session's history**, and every later
  turn of that session is refused with it. Only a fresh session recovers. Whether an agent
  switches model on a refusal, or stops and waits for a person, is the operator's setting in
  Claude Code (`switchModelsOnFlag`, `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK`), not the harness's.
- **A restart inside a burst wait.** With `timing.burstMs` on, each agent joins a person's quick
  pieces into one message on its own. Which pieces belong together is saved, so it survives a
  restart, but an agent that restarts at the wrong moment could still join them differently from
  the others, and the router's picks would then not line up. The fuzzer found it once in 2,000
  rooms, and that case is fixed. The burst wait is off by default.
- **Fast exchanges between agents** still lag behind the channel, since a model's turn takes
  seconds to minutes and the agent sees new messages only between turns.

## Running headless: switchboard as the host

`src/host.ts` is how an agent runs unless its team asks for `"mode": "tmux"`. Claude Code
runs headless through the Agent SDK (the same `claude` binary in stream-json mode), and switchboard
is the process that starts it, writes its input and reads its output. The harness itself (`core.ts`,
the record, the router, the tools) is the same in both modes; what to say to the agent and its
tools are in `agent.ts`, shared with the channel in `server.ts`.

In a terminal, switchboard can only push a channel notification and guess the rest. Claude Code
queues every channel message behind the current step and gives no receipt. The session's state
comes from hooks and from polling `claude agents --json`. The only way to stop a turn is an Escape
typed into tmux, which can land on the very turn that was about to read the message it was meant
to make way for. When switchboard is the host, all of this is reported instead:

- Every message handed over has a uuid. The CLI reports when it is queued, started, completed
  or cancelled. Every turn ends with a result. `session-host.ts` keeps the session's state in the
  record from those, in the same form the hook script writes for a terminal session.
- A message sent while a turn runs is folded in at the next step (Claude Code's steering). When it
  starts, the host tells the harness the agent has read it, so a plain reply settles it as well.
- With `features.interrupt`, a person's follow-up or edit to a message the agent is still on is
  sent after `interrupt()`. That stops exactly what was running, because the SDK guarantees that a message
  enqueued after an interrupt is never stopped by it. The interrupt's receipt lists what was still
  queued. In a
  local test a 20 s command stopped at 8.0 s, the new message started at 8.1 s and was answered at
  8.6 s.
- The tools run in the same process (an in-process MCP server), and the Stop gate is a hook
  callback with the same rule as the script (`stopgate.ts`).
- The session has the tools an interactive one has. An SDK session leaves some out unless the host
  says it can handle them: the Artifact tools need `CLAUDE_CODE_ARTIFACT` (the host sets it), and
  AskUserQuestion, plan mode and SendToProject need a host that takes permission prompts, so the
  host always passes `canUseTool`. In bypass mode only what needs a person reaches it: plan
  approval goes to the admins as the permission card, and AskUserQuestion is answered with "ask on
  Discord", where the people are. With `SWITCHBOARD_PERMISSIONS=ask`, every permission prompt goes
  to the admins as the card. Still missing headless: EndConversation and SendFeedback, which only
  an interactive session has.
- Programs on the same machine (watchers, start scripts) reach the session through `host.sock`
  with `say.ts`, where a terminal session would have keys typed into it. `say.ts --status` shows
  what the session is doing and what became of the last messages.
- A fresh start is the host exiting with a marker, as before; the container restarts.
- The session's own timers (CronCreate, ScheduleWakeup) live in its process and are gone after a
  restart, where an interactive `--continue` brought them back. The Stop hook reports them every
  turn; the host keeps the last list and, after a restart, tells the agent what it had so it can
  create them again.

**Remote Control.** `--remote-control` is for interactive sessions only, so the host asks the CLI
inside its session to run its own Remote Control bridge, the one `--rc` uses, through the SDK's
`Query.enableRemoteControl()` (`src/remote-control.ts`, turned on with
`SWITCHBOARD_REMOTE_CONTROL=<name>`). Everything the app does then works as with `--rc`: messages and
images, stop, model and effort, permission mode, slash commands, context usage. Each agent has one
session in the app, reattached after a restart and kept when the process exits. Claude Code ties
that session to the conversation, so a continued conversation gets the same session back, under
the name it was made with: a session made before the host named it keeps a generated
"<hostname>-<two words>" name (renaming it from the host does not reach the app; renaming it in
the app does). Tried live from the
iOS app. The method is in the SDK but not in its type declarations (anthropics/claude-agent-sdk-typescript#460
asks for that), so a test checks it is still there. The SDK's alpha `bridge` module was tried first
and also works, but it passes on only part of what the app sends (no effort, connectors, slash
commands or context usage).

It costs the terminal. Nobody can attach to an agent and watch it. Anything that relied on
typing into tmux has to use the socket instead. It does not start faster: most of an agent's start is reading what it
missed, in both modes.

Measured with Opus agents and a Sonnet router, with no burst wait: 31 of 32 on the split set and 50
of 50 on round 2 headless, against 32 of 32 and 46 of 50 in a terminal, where edits sent a second or
two after a question were answered in their first form.

## The post office

Built as far as the first bullet list below; the rest of this section is the plan it is part of.
Thomas set the rule for it (2026-12-04): an agent cares about answering whoever needs an answer,
not about where they are or how the answer gets there; and nothing the agents can do today may be
lost on the way, even if that takes a leaky abstraction or two.

What runs today, with `postOffice` set (off unless set, so nothing changes until a team turns it on):

- **The manager holds every agent's Discord connection, record and delivery rules** (`postoffice.ts`).
  Each agent has a desk there: the harness (`core.ts`) exactly as it runs in an agent's own
  container, with that agent's bot, record and config. So the rules for what reaches whom did not
  change; only where they run did. The manager's `postOffice.desks` names each agent's harness
  config and the files holding its bot token and its link token.
- **The agent's process keeps only the session** (`linked.ts`, used by `host.ts` when the agent's
  config has `postOffice`). It signs in over one WebSocket, the link (`link.ts`), with a token of
  its own, and holds no Discord token. Its tools and their instructions come from the post office
  when it signs in, and every tool call goes back over the link, except for two leaks the files
  need: a reply's files are read on the agent's side (that is where they are, and where its
  secrets are checked) and travel as bytes, and a download is fetched on the agent's side from the
  links the post office looks up. The session's state (working, idle, failed) is copied to the post
  office as the session host writes it, because the delivery rules read it there.
- **Nothing is lost on the link.** Deliveries are numbered and kept on the post office's disk until
  the agent acknowledges them, and sent again in order after a reconnect. The agent remembers the
  last number it handed its session and drops a repeat. A delivery the session cannot take (the
  agent is parked) is not acknowledged, so it comes again after the restart.
- **While a link is down the desk parks** (after 15 s, so a reconnect does not show): messages wait
  in the record with the parked reaction, and the bot's status says it is restarting. A desk that
  cannot start (Discord down, a bad token) is tried again every minute, and leaves the others alone.
- **Programs are senders too.** A program (a watcher, the idle nudge, later the schedule runner)
  has a token of its own in `postOffice.programs`, and `POST /say {agent, text}` hands the agent's
  session a local message from it. The token decides who it is from; a program cannot claim to be
  another. The message is kept until the agent takes it, like any delivery. `say.ts` does this from
  any machine with `SWITCHBOARD_POST_OFFICE` and `SWITCHBOARD_PROGRAM_TOKEN`, and still talks to
  the host's own socket without them.
- **Agents outside the team ask through the front door** (`src/sb`, Thomas's ask: any agent,
  Claude Code, Codex, Devin or a script, should be able to reach the team). It is an HTTP API with
  API keys on a port of its own in the manager, the only one meant to be reached from outside, and
  `sb`, a client that runs on Node or Bun. An ask becomes a post in a forum through a webhook,
  under the asker's name, like a guest in a shared Slack channel. The agents work it out there as
  in any conversation, and one answers with the `answer` tool: that answer, and nothing else said
  in the post, goes back to the asker, who waits for it with `sb wait`. A later answer is a
  revision. Asks are one answer out, because an agent waiting on the other side has to know when it
  has its answer.
- **The manager has a bot of its own** (`bot.ts`, step 4), a plain program, not an agent. The
  admins' slash commands: `/status` (each agent: running, linked, its session's state, what it has
  open, its last report, its fresh starts), `/restart`, `/fresh` (behind the post office the agent
  is told over its link), `/stop` and `/start`, for one agent or all. Each is checked against the
  admins in code and logged in the ops channel. Notices go there too, with buttons: a turn that
  failed in a way a fresh start does not cure (Restart, Fresh start), and an agent whose link has
  been down five minutes (Restart). It does not chat.
- **Every message with files gets their previews** (Thomas: "for everyone everywhere all the
  time"), not only those the router reads. A message that names its agent, or a DM, is handed over
  with the same previews the router makes (text from MarkItDown, a voice memo's transcript, an
  image, a PDF's first page), from the manager's converter (`POST /preview`); `download_attachment`
  still has the files themselves. A preview that fails leaves the message as it was.
- **Running out of usage is waited out** (Thomas: "gracefully handle usage limits"). The session
  host reads the CLI's rate-limit events: a rejected limit (not one that extra usage covers) holds
  everything for the session until the reset it names, or 30 minutes when it names none. The turn
  the limit stopped is not counted as a failure: once the limit resets, the agent is told why it
  stopped and is handed again what it was handling. Meanwhile the harness parks as for a deploy:
  messages wait with the parked reaction, the bot says "Out of usage: back at 14:00 UTC", and
  there are no reminders, stuck reports or idle nudges.
- Tested by `link.test.ts`, `postoffice.test.ts` (a fake Discord, and the agent's real side of the
  link with a stand-in for the session), and `test/linked-e2e.ts`, which runs `host.ts` with a real
  Claude Code session through a post office: the answer to a question came back out as the bot,
  and a file the agent attached crossed the link.

The rest of the plan:

- **Every message is an envelope with a `from` and a `to`**, and the manager delivers every one.
  That covers Discord events, an agent's replies, a program's messages and the manager's own
  (restart notices, scheduled prompts, idle nudges).
- **An address is anywhere a message can go**: an agent, a place in Discord (a channel, a
  thread, a DM to a person), or the team, where the router picks as it does now. Any sender may
  address anything.
- **Every sender has its own token, and the token decides `from`.** Each agent's harness, each
  program and the manager hold one. A sender cannot claim to be another, and a token can be
  revoked on its own.
- **Trust is the receiver's.** An agent is shown exactly who a message is from, and only an
  admin, a person, can approve anything, whatever path the message took. So no route needs to be
  blocked.
- With Discord moved into the manager, the manager is each agent's one inbox and outbox, with
  one log. The local socket goes, and `say.ts` becomes a client of the manager's API, usable from
  any machine with a token.
- The watchers and monitors an agent sets up for itself inside Claude Code are its own and are
  not touched by any of this.
- **The manager holds the router, the supervisor and the post office, and nothing else.** What
  sends messages (scheduled prompts, the idle nudge, CI watches) are programs of their own in this
  repository, each its own process with its own token, like airlock. The whole system is deployed
  as one set of containers (Kubernetes, or Docker Compose), with each program in its own
  container, so it runs anywhere without system-specific packaging.
- **The manager has its own Discord bot, and it is a plain program, not an agent.** It must work
  when the agents, or Claude itself, do not, and its levers should not be reachable by talking a
  model into them. Admins use slash commands (`/status`, `/restart`, `/fresh`, `/stop`, `/start`,
  for one agent or all), checked in code and logged in an ops channel, and buttons on its notices
  ("Bo is stuck on a permission prompt": Restart, Fresh start). It does not chat. An agent asked
  for judgement ("why is Bo stuck?") reads the manager's status and logs like any program. When
  it thinks something should be done, the manager posts that as a request, and an admin presses
  the button.
- **The team file is the values of a Helm chart**, and the chart is the one way to deploy:
  Kubernetes only, with k3s for a single machine. On NixOS, `services.k3s.autoDeployCharts` takes
  the chart and its values as Nix, so nexus needs only a few lines. Secrets are named in the
  values, never put in them. `deploy/k8s.ts` was ported to the chart's templates, checked by
  rendering both and comparing them.
- **What survives a restart.** Each agent keeps one volume for its home through restarts and
  fresh starts, and the manager can never delete one. An agent taken out of the team file is
  stopped and its volume kept (Helm leaves a StatefulSet's volumes in place, even on uninstall),
  so deleting one is done by hand. The manager gets a small volume for messages it could not yet
  deliver and its log. Programs get one only if they ask for it. Backups are the cluster's
  business.
- **Images are built with Nix** (`dockerTools.streamLayeredImage`), one per component (agent,
  manager, each program), and CI publishes them to a registry, so a deploy only pulls them. The
  flake exports `mkAgentImage { extraPackages }` for anyone who wants more tools baked in.
  Configuration is never in an image; it comes from the chart's values. The agent image carries
  Nix and its database (`includeNixDB`), so an agent can still `nix shell` a tool it lacks.

### Order of work

1. A trial on one real agent with the code as it is, headless.
2. Done: the deploy foundation: `deploy/k8s.ts` ported to the Helm chart (checked by rendering both
   and comparing), Nix-built images, CI that builds and publishes them.
3. Done: the post office: Discord connections move into the manager; envelopes, a token per sender,
   the "program" kind of sender.
4. Done: the manager's bot: slash commands, buttons on notices, an ops channel.
5. The first programs: the schedule runner and the idle nudge.
6. Moving the team to k3s on nexus, one agent at a time.

A board the agents run themselves comes after, as its own design round.

## Handoffs, with compaction as the safety net

With `features.handoff` (headless only), the agent hands off before its context gets long.
Compaction summarizes at whatever moment the window fills, and its summaries drop the agent's
instructions on *how* to work more than *what* it works on (arXiv 2610.31778 found the first
summary losing a third of a benchmark's rules, and more with each one). A handoff is the same
summary, written on purpose by the agent (Amp's "handoff", Anthropic's long-running harness).
Compaction stays on, so the window is never at risk. `src/handoff.ts`:

- The marks are shares of the model's context window, so they follow whatever model the agent
  runs: past `timing.handoffAt` (80%), the agent is asked at its next turn end to write a handoff
  (tasks as JSON, promises, rules and decisions from the conversation, files, next steps), and the
  host restarts into a fresh session; past `timing.handoffNowAt` (90%) mid-turn, the turn is
  interrupted first. They were 30% and 40%; Thomas raised them, and on Opus 5.5 (1M window,
  compaction at 967k) both still come before compaction.
- Idle: Claude Code also compacts on its own a conversation of 200k tokens or more that has been
  idle about 54 minutes, just before the hour-long prompt cache expires (`idleCompaction`,
  default on; seen at 230k and 893k in an interactive session). With high marks that would
  usually come first, and the handoff would be written from its summary. So the host turns it
  off (`settings: { idleCompaction: false }`) and does the same itself: idle
  `timing.handoffIdleMs` (50 minutes) with at least `timing.handoffIdleTokens` (200k), the agent
  is asked for its handoff while the cache is still warm, so writing it is cheap. Any turn, a
  message or a nudge, resets the clock, as it resets the cache.
- After a compaction (the PostCompact hook): with no note written for the open request, it is
  asked for again, since the request may have been summarized away; with one written, the agent is
  asked to check whether anything new needs adding to it.
- Each request has an id (`h-<date>-<time>`) and its note is `handoffs/<id>.md`, so the host knows
  which request a note answers and which is the latest.
- After a handoff, the session starts fresh and reads the latest note, told it is current. Nothing
  is summarized for it in between.
- After a restart that did not come from a handoff (a deploy, a rebuild, a crash), the host
  resumes the conversation once and asks for a handoff at once, then starts fresh from that note.
  With only a "stale" notice, everything since the last note was lost: Agent C's first rebuild
  lost almost two hours of work that way, and had to piece it back from Discord. An agent moving
  over from an interactive session is resumed the same way, so it needs no handoff by hand.
- Only once: if the resumed session stops before writing its note (it may be what crashes), the
  next start is fresh and told the latest note may be stale. A fresh start the manager asked for
  is never resumed.
- A note not written within ten minutes: restart anyway; the next session hears it may be stale.
- Remote Control gets a new session with every process, named when it is made, and the old one
  ends with it.

### Deploys that wait for the agents

A deploy that restarts an agent's container used to cut it off mid-thought, with the resumed
handoff above as the only repair. Now the deploy asks first (Thomas, 2026-12-01):

- `POST /prepare {agents: [ids or names] | "all", reason, notes}` on the manager's admin socket
  (`adminSocket`; whoever can open it is an admin, on a host only root) or its port with the admin
  secret. `GET /prepare/<id>` says who is ready, `POST /release` ends it. `src/prepare.ts` is the
  command a deploy runs: it waits until every agent is ready (exit 0) or the timeout passes (exit 3).
- Each harness polls `/orders` with its handovers. On an order, the agent is asked for its handoff
  with the deploy's words: its container, or the whole machine, may restart; pause and save; once
  the handoff is written its session ends, and anything after may be lost; which other agents are
  parking too, and not to try them, since they cannot answer. A handoff already asked for is asked
  again with these words.
- No note after ten minutes: the turn is interrupted and the agent is asked again (Thomas: wait
  10 minutes, force the message in, wait 10 more). Once the note is written, or ten minutes after
  that without one, the agent **parks**: the session
  is closed, the harness stays connected, messages wait in the record marked 💤, and the router
  still says whom they are for. The harness reports `/ready`, and the order is not handed out
  again, so a restarted agent does not hand off twice.
- The deploy restarts the container, and the session starts fresh from the note, told it is
  current, with the deploy's patch notes (`notes`) once. A parked agent whose container did not
  restart (the deploy failed, or left it alone) starts again the same way at `/release`, or on its
  own after two hours parked.
- The same patch notes go to people once per deploy: `prepare.ts announce` posts them through a
  Discord webhook (announce.ts), split under 2000 characters, with mentions and link previews off.
  It runs on the host, as the deploy does, because the manager has no way out to the internet; the
  webhook's URL is a file only root reads there. With no webhook it posts nothing, and it never
  fails a deploy.
- Thomas chose parking over running on after the handoff: nothing done after the note is lost,
  nothing starts that a restart cuts in half, and there is no second handoff to reconcile. The cost
  is that an agent waits a few minutes for a parked one.

## Paper cuts

Thomas asked for a way for agents to log what trips them up: a prompt that misleads, a command
they cannot run, a permission they lack, back-and-forth, running out of resources. He reads them
and decides what gets fixed.

- `paper_cut` (with `paperCuts`, a forum's id) posts one cut to the forum: a title, what happened,
  how often, what it cost, a fix if the agent has one, and the forum's tags by name. Every agent is
  told, in one line of its instructions, to log a cut rather than work around it in silence.
- The first call posts nothing and lists the open cuts. The agent then calls again with `same_as`,
  and its "+1 from <agent>" with its own how often and cost goes into that post, or with `new:
  true` to post. So the same cut is one post, and the common ones collect the replies.
- Open means a forum post that is not archived and not tagged won't fix or fixed. Thomas triages
  with the forum's tags (fix, won't fix, need more) and closes posts.
- A Discord forum and not GitHub issues: some cuts are about how the agents are prompted or what
  their machines hold, which stays out of repositories.

## Defaults

A team that sets nothing gets the setup that tested best: agents headless with the host, plain
history, router reading, passing and interrupts switched on, a Sonnet router, and no burst wait.
Sonnet and Opus routed equally well in the tests, at 1.8 s and 4.8 s a decision. Each switch can
still be turned off in the team file (`features`, `timing`, `router`), and `"mode": "tmux"` keeps
Claude Code in a terminal for an agent someone wants to watch.
