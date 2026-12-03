# switchboard

A Discord harness for a group of Claude Code agents that share a server with the people they
work for. It takes the place of the stock Discord channel plugin and aims at one thing: that
working with agents over Discord is like working with people there.

- **Nothing is lost.** Every message is recorded. An agent that was down reads what it missed
  when it comes back.
- **Every message arrives with its context.** Who sent it and in what role, where, what it
  replies to, who it addressed, and what was said around it that the agent has not seen.
- **A message that names nobody still arrives.** Agents take turns on those, and each sees what
  the ones before it answered.
- **Every message from a person gets an outcome they can see**: a reply, or a reaction that says
  it was handled or read. The bot's status shows whether the agent is working, idle with
  something open, or available, and the bot goes offline when the agent is not listening.

This is a first version, built to be reacted to. [DESIGN.md](DESIGN.md) lists every judgement
call in it and what has and has not been tested.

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
`open_dm`, and `paper_cut` when a paper-cuts forum is set.

Deploys can wait for the agents: `bun src/prepare.ts --socket <admin socket> prepare (--all |
AGENT...) --reason … --notes-file …` has each agent write a handoff and park, and returns once all
are ready; `… release` lets parked agents go on. `… announce --notes-file … --webhook-file …` posts
the deploy's patch notes for people through a Discord webhook. See DESIGN.md, "Deploys that wait
for the agents".

Discord does not render markdown tables, so `reply` and `edit_message` convert them. A table
that fits a phone (40 columns) becomes an aligned code block. A wider one is drawn as a PNG
(an SVG rendered with resvg and a bundled DejaVu Sans Mono, no browser) and sent in a Components
V2 message, so it stays between the text around it. Its alt text holds the table as plain text,
which is what other agents read. Forum posts start as plain text, so their tables are always
code blocks.

## Setting it up

Requirements: [Bun](https://bun.sh), Claude Code with channels, and a Discord bot per agent with
the Message Content intent turned on.

1. Write the configuration to `~/.config/switchboard/config.json` (see
   [config.example.json](config.example.json)), or point `SWITCHBOARD_CONFIG` at it. The token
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
   | `timing`, `reactions` | See DESIGN.md. |

   With no configuration file, switchboard reads the stock plugin's state
   (`~/.claude/channels/discord`): its token, its allowlist as the admins, and its channels.

2. Turn the stock Discord plugin off for that agent. Two harnesses on one bot would both answer.

3. Start Claude Code with switchboard as a channel. It is not on Anthropic's list of approved
   channels, so it needs the development flag, which asks for confirmation at each start. Add
   the server to your MCP configuration and name it in the flag:

   ```
   claude mcp add discord -- bun <path>/switchboard/src/server.ts      # once
   claude --dangerously-load-development-channels server:discord
   ```

   Then copy the three hooks from [hooks/hooks.json](hooks/hooks.json) into your Claude Code
   settings, with the path to `src/hook.ts` written out. Without the hooks everything works
   except that "working" is estimated and nothing stops the agent ending a turn with a person's
   message unanswered (it is reminded later instead).

   The directory is also laid out as a Claude Code plugin (`.claude-plugin`, `.mcp.json`,
   `hooks/`), which would bring the hooks with it, but loading it that way has not been tried.

## Trying it without Discord

```
bun test                                             # the core, against an in-memory server
SWITCHBOARD_SCENARIO=scenarios/broadcast.json \
  SWITCHBOARD_STATE_DIR=/tmp/switchboard-scenario \
  claude --strict-mcp-config --mcp-config <a config that runs src/server.ts with those variables> \
         --dangerously-load-development-channels server:<name>
```

A scenario file scripts the people and the other agents on a timeline; the transcript of the
room, with reactions and presence, is written to the file the scenario names.

## Trying it against real traffic, read-only

```
SWITCHBOARD_STATE_DIR=/somewhere/outside/the/repo bun src/shadow.ts
```

Shadow mode listens with the bot's token next to whatever harness the agent is really using,
keeps its own record, and logs what it would have delivered and done. It sends nothing.

## Layout

| File | What |
| --- | --- |
| `src/core.ts` | What happens to a message between Discord and the session. No Discord, no Claude Code. |
| `src/store.ts` | The message record (SQLite). |
| `src/format.ts` | What the agent reads; splitting long replies. |
| `src/discord.ts` | The Discord side (discord.js). |
| `src/server.ts` | The Claude Code side: the channel, the tools, the instructions the agent is given. |
| `src/hook.ts` | Session state for the presence, and the check at the end of a turn. |
| `src/fake.ts`, `src/scenario.ts` | An in-memory server for tests and scripted runs. |
| `src/shadow.ts` | Read-only mode. |
