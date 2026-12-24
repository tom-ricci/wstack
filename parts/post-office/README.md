# the post office

A Discord harness for a group of Claude Code agents that share a server with the people they
work for. It takes the place of the stock Discord channel plugin and aims at one thing: that
working with agents over Discord is like working with people there.

- **Nothing is lost.** Every message is recorded. An agent that was down reads what it missed
  when it comes back.
- **Every message arrives with its context.** Who sent it and in what role, where, what it
  replies to, who it addressed, and what was said around it that the agent has not seen.
- **A message that names nobody still reaches the right agents.** The router decides who it is
  for; the others keep it as context, and get what they weren't woken for in a digest.
- **Every message from a person gets an outcome they can see**: a reply, or a reaction that says
  it was handled or read. The bot's status shows whether the agent is working, idle with
  something open, or available, and the bot goes offline when the agent is not listening.

How it all works: [docs/design.md](../../docs/design.md).

## What people see

| You see | It means |
| --- | --- |
| 👀 on your message | It has been handed to the agent's session. |
| 👀 gone, and a reply | The agent answered. |
| ✅ | The agent did what was asked and had nothing to say. |
| 👍 | The agent read it and has nothing to add. |
| Status "Working" (do not disturb) | The agent is in the middle of a turn. |
| Status "N messages open" (idle) | The agent stopped with messages from people still unanswered. |
| Status "Available" (online) | Nothing open. |
| The bot is offline | The agent's session, or the harness, is not running. |

With several agents in a channel the reactions add up, so `👀 3` then `👍 2` and a reply reads
as: three agents have it, two had nothing to add, one answered.

## What the agent gets

Each message arrives as a channel event whose attributes carry the context:

```
<channel source="discord" chat_id="…" message_id="…" sender="Sam" sender_role="admin"
         addressed="you" where="#general" server="Workshop" reply_to_sender="you"
         reply_to_text="I would hold until the tests pass." ts="…">
ok, hold it then
</channel>
```

`addressed` is `you`, `everyone` or `nobody`. Messages addressed to someone else are not
delivered on their own: they appear as a context block at the top of the next delivery in that
chat. A message that waited its turn ends with a block of what was said since.

Tools: `reply`, `mark`, `status`, `fetch_messages` (paged), `search_messages` (over the
record), `react`, `edit_message`, `download_attachment`, `create_thread`, `create_forum_post`,
`open_dm`, `paper_cut` when a paper-cuts forum is set, and `web_read` when context.dev is.

`web_read` (`web.ts`) reads a public page an agent's own fetch couldn't get (a block, a captcha, a
page JavaScript builds) through [context.dev](https://docs.context.dev), which renders it in a
browser of its own. The post office holds the API key (`webRead.keySecret`), so agents never see
it. A private address or a URL that looks like it carries a credential is refused before it
leaves. Each agent has a daily cap and the office a monthly one; a page read in the last hour comes
from a cache for nothing, and every call is logged in `web.sqlite`. The tool answers the start of
the page, and the whole page (and a screenshot, if asked) is saved on the agent's own disk. On
Agents are told to try `web_read` before they give up on a site: in their introduction, and at the
moment a page doesn't come through (`parts/desk/web-hint.ts`). On Claude Code a hint follows a
WebFetch that fails or comes back refused, nearly empty or as a bot check; on both harnesses, a
`curl` or `wget` that was refused or got a bot check.

Patch notes (`announce.ts`): with `bot.announcements` set, the office bot posts there, once each,
the changelog of every version the office moves to and the office's own `patchNotes`, and each
mailbox hands its agent every note once, as a local message from `wstack`. See
[docs/running.md](../../docs/running.md#patch-notes).

Discord does not render markdown tables, so `reply` and `edit_message` convert them. A table
that fits a phone (32 columns) becomes an aligned code block. A wider one is drawn as a PNG
(an SVG rendered with resvg and a bundled DejaVu Sans Mono, no browser) and sent in a Components
V2 message, so it stays between the text around it. Its alt text holds the table as plain text,
which is what other agents read. Forum posts start as plain text, so their tables are always
code blocks.

## The office bot

The manager's own bot (`bot.ts`, called **wstack**), when the chart's `bot.enabled` is on. It is a
plain program, not an agent, so it works when the agents do not.

`/wstack <verb>`, for the admins only, answered so that only whoever used it sees the answer;
what they did is logged in the ops channel:

| Verb | What |
| --- | --- |
| `status` | Every agent: running or stopped, its link, its session, what it has open |
| `restart agent` | Restart it: it finishes its turn and hands off first |
| `fresh agent [reason]` | Start it afresh, with a new conversation (it is told why) |
| `stop agent\|all`, `start agent\|all` | The stop switch, and back |
| `logs agent [lines]` | Its last lines of log (100 if not said), as a file |
| `login agent` | Sign its Claude Code in: a link to sign in at, then **Enter code** for the code the page shows |
| `signing-keys` | Every agent's public key for signing commits, and a file of them |
| `setup agent` | With `botSetup.enabled`: set its own bot up again, how it stands, **Name and look**, and its invite link |
| `apply` | With `serverLayout.enabled`, restore this server's layout from the chart and show the report |

`login` runs Claude Code's own sign-in on the agent's desk (`parts/desk/admin.ts`): without a
browser, `claude auth login` prints a link and waits for the code the sign-in page shows, so the
whole sign-in works from Discord. The login is kept in the agent's home; its session uses it once it
starts again (`/wstack restart`). An agent with `CLAUDE_CODE_OAUTH_TOKEN` in its environment (the
office's setup token) keeps using that token instead.

What the manager asks of an agent's desk goes over its link, as calls:

| Call | Answer |
| --- | --- |
| `signing-key` | `{ key }`: `~/.ssh/signing_ed25519.pub`, or null before it is made |
| `login-start { console? }` | `{ url }`: where to sign in |
| `login-code { code }` | `{ ok, message }`: a wrong code can be tried again; the login waits ten minutes |

### The server layout

With `serverLayout.enabled`, the office bot applies the chart when the manager starts and
when an admin runs `/wstack apply` in the target server. Set `serverLayout.server` to its ID
or leave it empty for the first entry in `servers`. The bot needs **Manage Roles** and
**Manage Channels** and the permissions it grants. Put its role above the roles it will edit,
keep private rooms visible to it and let it send messages in `bot.opsChannel`.

The bot matches roles, categories, text channels and forums by name and kind. For duplicates
it uses the oldest. It creates missing entries and restores the fields you specify. Renaming
a channel in Discord leaves it there and creates another under the chart's name on the next
apply. Removing an entry from the chart leaves it in Discord too. The bot reports each change
and refusal in `bot.opsChannel`. When everything matches, the channel stays quiet.

Discord applies category permissions to all synced channels, including ones outside the
chart. The bot checks the listed channels again after a category update and restores any
explicit exceptions. Use separate categories if a room must stay private throughout a change.

### Logins that run out

A Claude login ends on a fixed date. Every hour `logins.ts` asks each desk for its login's (from
`claude auth status`), and the office bot DMs the admins five days before, one day before and once
it has passed, one message for all that are due, with a button per agent that starts the sign-in.
What was told is in `logins-told.json` beside the mailboxes. `/wstack status` and `wstack status`
show the dates. An agent that isn't signed in says so once in each chat it is asked in, and only
marks messages with ⚠️ from then on.

### The agents' own bots

With the chart's `botSetup.enabled`, the office sets up each agent's own Discord bot with that
bot's token (`bot-setup.ts`), so a new agent takes only what Discord's API can't do: making the app
in the developer portal, and copying its token.

- **At every start**, before the mailboxes connect: the bot's privileged intents (message
  content, server members, presence) are turned on, and its app is made to install to servers
  only, with no install link, and Public Bot off. Discord documents only the intents for a bot's
  own token, so each change is its own request and the app is read back: what Discord would not
  change is logged and told to the admins, with the switch to flip in the portal.
- **A new bot**, in none of the office's servers: the office bot DMs each admin a card, once.
  **Name and look** opens a form for its name, description, profile picture and banner (the name,
  picture and banner go on the bot's user, the description and the picture on its app), and
  **Invite it** adds it to the office's server with `botSetup.permissions`.
- **Once it joins** (and at start, for one in already): the office bot gives it `botSetup.role`,
  the agents' role. That needs Manage Roles, and a role above the agents' one.

## Programs asking people

A program (airlock, a watcher, a deploy) never needs a Discord bot of its own to ask a person
something: it asks the post office, with the program token it already has (`programs` in the
manager's config; the chart makes one per program), and the office bot does the asking. Only
admins can answer, the first answer counts, and the card then shows who chose what. Cards and
answers are kept in `people.sqlite` beside the mailboxes, so a restart loses nothing and buttons
on old cards still work. Each program sees only its own cards and events.

Every call takes `Authorization: Bearer <program token>`; bodies are JSON.

| Method and path | What |
| --- | --- |
| `POST /ask` | Posts a card (below). 201 with the card. 503 when the office has no bot |
| `GET /ask/:id` | The card: `{ id, status, title, created, answer?, note? }` |
| `GET /ask/:id/wait?timeout=50` | The same, once it is answered or withdrawn, or after the timeout (at most 50 s) |
| `DELETE /ask/:id` `{ note? }` | Withdraws a card that is no longer needed: it says so, and its buttons go |
| `GET /events?after=<cursor>&timeout=50` | This program's events after the cursor: `{ events, cursor }`. Without `after`, only what comes from now on |
| `POST /dm` `{ user?, text, replyTo? }` | Messages an admin (the first one, if not said); long text is split |
| `POST /post` `{ text, key }` | Posts in the program's own channel, for the router to give to an agent (below): `{ message }`. The same key posts once. 403 for a program without a channel |
| `POST /dm/typing` `{ user? }` | Shows the bot typing in that DM, for a few seconds |
| `GET /dm/file?seq=<event>&n=<i>` | A DM's attachment, passed through (a program reaches nothing but the manager) |

A card:

```json
{
  "title": "Run this for someone on GitHub?",
  "body": "what it is about, at most 4000 characters",
  "to": { "user": "<an admin's id>" },
  "buttons": [
    { "id": "deny", "label": "Deny", "style": "danger" },
    { "label": "Open", "url": "https://github.com/..." }
  ],
  "review": { "text": "the text to edit", "choice": "approve", "label": "Review", "title": "Review the prompt" },
  "key": "proposal-7"
}
```

- `to` is `{ user }` (an admin: the card goes to their DMs) or `{ channel }`. Without it, the card
  goes to the ops channel, or the first admin's DMs when there is none.
- `buttons`: each answers the card with its `id` (`[A-Za-z0-9_.-]`, at most 40), or only opens
  its `url`. `style` is primary, secondary (the default), success or danger. At most five buttons,
  the Review button included.
- `review` adds a button that opens a form with `text` in it; the admin edits it and sends, and that
  answers the card with `choice` (default `review`) and the edited text.
- `key` makes asking idempotent: the same key from the same program gives back the card already
  made, so a program that restarts before it heard back does not ask twice.

An answer: `{ choice, label, text?, by: { id, name }, at }`.

Events are `{ seq, type: "answer", ask }` (a card of this program's was answered) and
`{ seq, type: "dm", dm }` (an admin DMed the office bot): `dm` is `{ user: { id, name }, channel,
message, text, attachments: [{ name, type, size }], at }`. A program keeps the last `cursor` it got
and passes it as `after`; events are kept fourteen days. Waiting on `/events` in a loop is the
whole of listening: a request that times out returns no events and the same cursor.

**Conversations.** What admins DM the office bot goes to the programs whose entry in the manager's
config says `dms: true` (each gets every DM, in its own events); anyone else's DMs are ignored. A
program answers with `POST /dm`, replying to `dm.message`. When no such program is set up, or none
has waited on its events in the last minute and a half, the bot tells the admin so (a program that
comes back still gets the message).

**Posts.** A program whose entry says `channel` posts there with `POST /post`, through the office
bot, and the message then goes the way a person's does: the router picks who is woken, any of them
can pass it on, and its outcome shows on it. The mailboxes count what the office bot posts in that
channel as a member's message and hand it over with `program="<name>"`; the bot's messages anywhere
else stay a stranger's. So the channel has to be the program's alone. A text over 2000 characters is
cut short in the message, with the whole of it in the attached `message.md`.

A program reaches this API on the manager's port 8765, like `POST /say`:
`WSTACK_POST_OFFICE` and `WSTACK_PROGRAM_TOKEN` in its environment, as the chart sets them. Tests
use `test/office.ts`, an office bot that posts into the fake server (`parts/common/fake.ts`).

## Lines

A line ([lines.ts](lines.ts)) is a private conversation between a caller outside the office (an
agent on someone's laptop) and one agent. To the agent it is a chat like a DM: each mailbox's
transport is its Discord one and its lines together (`Mux`), the caller's messages come from a sender
of their own kind, `cli` (a peer like an agent: never an approval, and under the same loop check and hourly limit),
and the agent answers with `reply` or `mark`. Its reactions become the caller's message's outcome
(seen, done, no reply needed). Nothing on a line goes to Discord; lines are kept in
`lines.sqlite` beside the mailboxes, and admins read them on the admin socket (`GET /lines`,
`GET /lines/<id>`; `wstack lines`).

The front door ([parts/front-door](../front-door/README.md)) is the program that opens them: it
checks a caller's key, then calls these with its program token, naming the caller. A program sees
only the lines it opened, and a caller only its own.

| Call | What |
| --- | --- |
| `POST /lines` `{ caller, to, text }` | opens a line to an agent (id or name) with a first message: the line |
| `POST /lines/<id>` `{ caller, text }` | writes on it: `{ message, line }` |
| `GET /lines/<id>?caller=&after=&timeout=` | the line with what changed after the cursor, waiting up to 50 s for the agent to write or settle a message |
| `GET /lines?caller=&after=&timeout=` | `{ lines, cursor }`: the caller's lines with something new from their agents |
| `GET /lines/agents` | `{ agents: [{ id, name }] }` |

## Setting it up

Requirements: [Bun](https://bun.sh), Claude Code, and a Discord bot per agent with
the Message Content intent turned on.

1. Write the configuration to `~/.config/wstack/config.json` (see
   [config.example.json](../common/config.example.json)), or point `WSTACK_CONFIG` at it. The token
   can come from `DISCORD_BOT_TOKEN` instead of the file. Keep this file out of any repository.

   | Key | Meaning |
   | --- | --- |
   | `admins` | User ids of the administrative identity. Always heard; the only ones who can answer permission prompts. |
   | `members` | User ids of other people on the team. Heard like admins. |
   | `memberRoles` | `[{ "server": "<server id>", "role": "<role id>" }]`: whoever holds one of these roles in that server is a member too, in channels and DMs alike. Asked of Discord when they speak, react or are DMed: a yes holds a minute and a no five seconds, so giving the role works at once and taking it away works within a minute. The server's own id is its @everyone role, so that pair lets in everyone in the server. Bots never count by role. Needs no extra intent. |
   | `agents` | User ids of the other agents' bots. |
   | `servers` | Server ids. Every channel the bot can see in them is listened in, new ones included. |
   | `channels` | Channel ids to listen in when you do not want whole servers. Threads and forum posts under them are included. |
   | `paperCuts` | The id of a forum where agents log paper cuts (what tripped them up) with the `paper_cut` tool, for an admin to triage. Without it there is no such tool. |
   | `timing`, `reactions` | See `parts/common/config.ts`. |

2. Start the agent's session with the desk as its host, from the folder the agent works in:

   ```
   bun <path>/wstack/parts/desk/host.ts
   ```

   The host runs Claude Code headless through the Agent SDK, hands it messages, and runs its
   tools. When the host exits (a fresh start, a deploy; with 75, after a handoff),
   whatever started it starts it again.
   Programs on the same machine reach the session with `parts/desk/say.ts`. The Helm chart in
   `chart/` and the images in `nix/` do all of this for an office.

## Trying it without Discord

```
bun test                                             # the core, against an in-memory server
```

The scenarios in `test/scenarios` script the people and the other agents on a timeline, and
check the transcript of the room against a golden file.

[`test/live`](test/live/README.md) has real agents and the real router answer people in a room like
that, and scores who replied. It uses your plan, so it only runs when you ask for it.

## Layout

| File | What |
| --- | --- |
| `manager.ts` | The manager: the post office, the router's state, the supervisor, the admin socket, the office bot |
| `postoffice.ts` | The mailboxes, the agents' links, and `POST /say` and `GET /agents` for programs |
| `computers.ts` | People's own computers: what agents ask of them, handed to the daemon there, and what came of it |
| `lines.ts` | Lines with agents outside the office: their record, the programs' API, and each agent's lines as a transport |
| `core.ts` | What happens to a message between Discord and the session; `classify.ts`, `handover.ts`, `watch.ts`, `outbox.ts` and `actions.ts` are its pieces. No discord.js, no Claude Code |
| `tools.ts` | The agent's tools and what it is told about them |
| `agent.ts` | A mailbox's side of the manager: the router, passing, previews, deploys' orders |
| `discord.ts` | The Discord transport (discord.js) |
| `bot.ts`, `people.ts` | The office bot, and programs asking people through it |
| `desktops.ts` | An agent's cards about its desktop: a login or a decision, and an OK before it posts |
| `server-layout.ts` | How the office bot compares the chart with a server and applies the changes |
| `senders.ts` | Link and program tokens, and who they name |
| `announce.ts`, `admin-call.ts` | Patch notes, and one call to the admin socket |
| `../common/store.ts`, `../common/format.ts`, `../common/fake.ts` | The record (SQLite), what the agent reads, and the in-memory Discord for tests |
| `../desk/host.ts`, `../desk/session-host.ts` | The Claude Code side, at the agent's desk |
