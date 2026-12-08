# The chat transport

Everything an agent's mailbox needs from a chat app goes through one interface, `Transport`, in
[parts/common/types.ts](../parts/common/types.ts). The delivery rules
([parts/post-office/core.ts](../parts/post-office/core.ts) and the files beside it) know nothing
of discord.js: they read and write the plain shapes in that file. Two transports exist today:

- `DiscordTransport` ([parts/post-office/discord.ts](../parts/post-office/discord.ts)), the real
  one, one per agent's bot;
- `FakeTransport` ([parts/common/fake.ts](../parts/common/fake.ts)), an in-memory server that
  every test of the post office runs against, several agents sharing one `FakeServer`.

Adding an app (Slack, Matrix, Teams...) starts with a third. This page is what it has to do, and
what else in wstack is still shaped like Discord.

## The interface

One transport is one agent's identity in the app: its bot, its connection, what it can see.

| Method | What it must do |
| --- | --- |
| `me()` | This bot's `{ id, name }`, and `roleIds(serverId)`: the roles it holds there (a message mentioning one of them is addressed to `everyone`) |
| `start(handlers)` | Connect, and from then on call the handlers (below) for what happens in the chats it listens in. Resolves once connected |
| `stop()` | Disconnect |
| `listChannels()` | The channels, forums, threads and forum posts it listens in, as `ChannelInfo` (with a forum's tags) |
| `channel(id)` | One `ChannelInfo`, or null |
| `history(channelId, { limit, before, after, around })` | Messages as `Msg`, oldest first. Catch-up after downtime pages through this with `after` |
| `send(channelId, { text, replyTo?, files?, parts? })` | Post a message, as a reply when `replyTo` is set, with files from local paths; returns its id. `text` is always the whole message as plain text; `parts`, when set, lays it out with images (a table drawn as a PNG) |
| `edit(channelId, messageId, text, parts?)` | Edit one of its own messages |
| `react`, `unreact` | Add or remove its reaction (an emoji) on a message |
| `typing(channelId)` | Show it typing, for a few seconds |
| `createThread(channelId, name, messageId?)` | A thread, on a message or not; returns its id |
| `createForumPost(channelId, title, text, tags)` | A post in a forum, with tags by name; returns its id |
| `openDm(userId)` | The DM chat with a person; returns its id |
| `setPresence({ status, text })` | How the bot shows: `online`, `idle` or `dnd`, with a line of text |
| `download(channelId, messageId, dir)` | Save a message's attachments into `dir`; returns their paths |
| `members()` | Who is in its servers and who is online, as far as it may see; empty when it may not |
| `names(ids)` | The names people see for these user ids |
| `rolesOf(serverId, userId)` | A person's role ids there, asked now (not from a cache); null when they aren't in it or are a bot; **throws** when the app can't be asked (the person then counts as a stranger for that message) |
| `askPermission(userIds, request)` | Show a permission prompt to these people (the admins) with allow and deny, and report the answer with `onPermissionAnswer` |

The handlers it calls:

| Handler | When |
| --- | --- |
| `onMessage(msg)` | A new message in a chat it listens in, its own included |
| `onEdit(msg)` | A message was edited (the whole message, as it is now) |
| `onDelete(channelId, messageId)` | A message was deleted |
| `onReaction(reaction)` | Someone reacted to a message |
| `onPermissionAnswer(requestId, allow, userId, note?, userName?)` | Someone answered a permission prompt; `note` is what they wrote for the agent |
| `onReconnect()` | The connection was lost and made anew, so messages may have been missed (the mailbox catches up) |

### The shapes

- **`Msg`**: `id`, `channelId`, the author (`authorId`, `authorName`, `authorIsBot`, `webhook`),
  `content`, `createdAt` and `editedAt` (milliseconds), the message it replies to
  (`replyToId`, and when the app sends them along `replyToAuthorId`, `replyToAuthorName`,
  `replyToText`), `mentions` (`{ id, name, bot }`), `mentionRoleIds`, `mentionEveryone`,
  `attachments` (`{ id, name, type, size, url }`), `extra` (text recovered from forwards, embeds
  and polls), `reactions`, `pinned`, and `system` for the app's own notices.
- **`ChannelInfo`**: `id`, `kind` (`text`, `thread`, `forum`, `forum_post`, `dm`, `other`),
  `name`, its parent for a thread or post, its server, the other person for a DM, and tags.
- **Ids are strings.** The record orders messages by id (by length, then as text), as Discord's
  snowflakes sort: an app whose ids don't grow with time needs that comparison
  ([parts/common/store.ts](../parts/common/store.ts)) to change with it.

Who someone is (admin, member, agent, stranger) is decided by the mailbox from these ids and the
config (`admins`, `members`, `memberRoles`, `agents`), never by the transport.

## Plugging one in

The manager makes each mailbox's transport in one place, `transportFor` in
[parts/post-office/manager.ts](../parts/post-office/manager.ts), which today always makes a
`DiscordTransport` from the mailbox's config (its token, servers, channels, intents). A second
app means choosing there from the config, a setting for it in the chart's values and schema, and
the Secret its token comes from. Nothing in the desk changes: it sees only the post office.

## What is still shaped like Discord

A transport alone gets messages in and out; these are the other places that assume Discord, and
would need a look for an app that differs:

- **Mentions.** Agents write `@Name`, and the post office turns that into Discord's `<@id>`, and
  `<@id>` in what it reads back into `@Name` ([parts/post-office/actions.ts](../parts/post-office/actions.ts)).
- **Message length**: 2000 characters (`MESSAGE_LIMIT` in [parts/common/format.ts](../parts/common/format.ts));
  longer replies are split there. Tables become code blocks or a PNG in a Components V2 message.
- **What the agent is told**: the tools' instructions ([parts/post-office/tools.ts](../parts/post-office/tools.ts))
  and its CLAUDE.md introduction speak of Discord, its timestamps and its forums, and messages
  arrive as `<channel source="discord">`.
- **Reactions** are emoji, and status is a presence (`online`, `idle`, `dnd`).
- **Ids in the values** are checked as digits (`^[0-9]+$` in the schema).
- **The office bot** ([parts/post-office/bot.ts](../parts/post-office/bot.ts)) uses discord.js
  directly: slash commands, buttons, forms and DMs. Programs ask people through its API, not
  through Discord, so a second app would need a second bot behind the same API.
- **Webhooks**: the front door posts asks into a forum through a Discord webhook, and deploy
  announcements go through one ([parts/post-office/announce.ts](../parts/post-office/announce.ts)).

## Testing one

The post office's tests and scripted scenarios ([parts/post-office/test/scenarios](../parts/post-office/test/scenarios/))
run against `FakeTransport`, which is also the most complete description of what the rules
expect of a transport: read it next to `DiscordTransport` when writing a third. A new transport
should get tests of its own for how it turns the app's events into `Msg`, `Reaction` and
`ChannelInfo`, and a scripted check against a real workspace of the app, as
[parts/desk/linked-e2e.ts](../parts/desk/linked-e2e.ts) does for a real session.
