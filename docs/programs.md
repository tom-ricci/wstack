# Writing a program

A program is something that isn't an agent but has something to tell one: a watcher, a schedule,
a CI hook, a deploy. It sends an agent a message the agent reads as automated (a local message,
never a person's instruction or approval), and it can ask people things through the office bot.
It never needs a Discord bot or a Claude login of its own.

There are two places a program can run:

- **On an agent's own machine**, for that agent, as a script it (or you) puts in its
  `~/.config/agent-start.d/`. No token needed. [Below](#on-an-agents-machine).
- **In the office**, as a pod of its own with a program token, for any agent. The idle nudge,
  the schedule and airlock are such programs. [Below](#in-the-office).

## On an agent's machine

Every agent's pod has `wstack-say`, which hands its own session a message through the desk's
socket:

```sh
wstack-say --from ci-watch "The nightly build on main failed: https://ci.example.com/run/42"
wstack-say --status        # what the session is doing, and what became of the last messages
```

The session gets it as `<channel source="local" from="ci-watch">`. An executable in
`~/.config/agent-start.d/` starts in the background with the agent's container (its output goes
to `~/.local/state/agent-start.log`), so a watcher there survives restarts:

```sh
#!/bin/sh
# ~/.config/agent-start.d/ci-watch: tell the agent when main goes red
while sleep 300; do
  if ! gh run list --branch main --limit 1 --json conclusion -q '.[0].conclusion' | grep -q success; then
    wstack-say --from ci-watch "main is red: gh run list --branch main"
  fi
done
```

While the agent's pod is being stopped, `wstack-say` is refused (409); try again once its next pod is up.

## In the office

An office program runs in its own pod and reaches only the post office, at `WSTACK_POST_OFFICE`
(the manager's port 8765), with its token in `WSTACK_PROGRAM_TOKEN`. **The token is its
identity.** The post office names the program from it on everything it sends, and a program
can't claim to be another. Each request carries it as `Authorization: Bearer <token>`; bodies are
JSON.

The chart makes the tokens (the Secret `programs`, one key per program, kept across upgrades),
the program's Deployment, and its entry in the manager's config. Today it does that for the
office's own programs only, so a new office program is a change to this repository: its code in
`programs/<name>/` with its tests, and in the chart a Deployment like the schedule's (the labels
`wstack/role: program` and `wstack/agent: <name>`, so the programs' NetworkPolicy applies), a key
in the `programs` Secret, and an entry in the manager's `postOffice.programs` (with `dms: true`
if it talks with the admins). See [CONTRIBUTING.md](../CONTRIBUTING.md).

### Messages to agents

| Method and path | Body | Answer |
| --- | --- | --- |
| `POST /say` | `{ agent, text }` | `{ seq, delivered }`: `delivered` is false when the agent is away; the message is kept until it takes it |
| `GET /agents` | | `[{ id, name, linked, parked, open, session, limitedUntil? }]`: each agent's link, whether it is parked, how many messages from people it has open, and its session's state (`working`, `idle`, `failed`) |

`agent` is the agent's id. A bad token is 401, an unknown agent 404, empty text 400.

```ts
const office = process.env.WSTACK_POST_OFFICE!
const headers = { authorization: `Bearer ${process.env.WSTACK_PROGRAM_TOKEN}`, 'content-type': 'application/json' }

const agents = (await (await fetch(`${office}/agents`, { headers })).json()) as { id: string; session: string | null }[]
for (const agent of agents.filter(a => a.session === 'idle')) {
  await fetch(`${office}/say`, { method: 'POST', headers, body: JSON.stringify({ agent: agent.id, text: 'The release branch is cut.' }) })
}
```

Write the text for an agent. Say what happened, where to look, and what (if anything) is expected.
The agent is told local messages are automated; it acts on them as their text says and owes no
reply on Discord.

### Asking people

A program asks people through the office bot (`bot.enabled`), never with a bot of its own. Only
admins can answer, the first answer counts, and the card then shows who chose what. Cards and
answers are kept across restarts.

| Method and path | What |
| --- | --- |
| `POST /ask` | Posts a card; 201 with it (503 when the office has no bot) |
| `GET /ask/:id` | The card: `{ id, status, title, created, answer?, note? }`, `status` being `open`, `answered` or `withdrawn` |
| `GET /ask/:id/wait?timeout=50` | The same, once it is answered or withdrawn, or after the timeout (at most 50 s) |
| `DELETE /ask/:id` `{ note? }` | Withdraws a card that is no longer needed |
| `GET /events?after=<cursor>&timeout=50` | This program's events after the cursor: answers to its cards, and the admins' DMs if it takes them |
| `POST /dm` `{ user?, text, replyTo? }` | Messages an admin (the first one, if not said) |
| `POST /dm/typing` `{ user? }` | Shows the bot typing in that DM |
| `GET /dm/file?seq=<event>&n=<i>` | An attachment of an admin's DM |

A card:

```json
{
  "title": "Deploy the release now?",
  "body": "v0.1.0 is built and its tests passed. At most 4000 characters.",
  "to": { "user": "<an admin's id>" },
  "buttons": [
    { "id": "deploy", "label": "Deploy", "style": "success" },
    { "id": "later", "label": "Not now" },
    { "label": "Open", "url": "https://github.com/example-org/example/releases" }
  ],
  "key": "deploy-v0.1.0"
}
```

- `to` is `{ user }` (an admin's DMs) or `{ channel }`; without it, the ops channel.
- `buttons`: up to five, each answering with its `id` or only opening its `url`. `style` is
  `primary`, `secondary` (the default), `success` or `danger`.
- `review: { text, choice?, label?, title? }` adds a button that opens a form with `text` to
  edit; sending it answers with `choice` and the edited text.
- `key` makes asking idempotent. The same key from the same program gives back the card already
  made, so a program that restarts before it heard back doesn't ask twice.

An answer is `{ choice, label, text?, by: { id, name }, at }`. Waiting is a loop of long polls:

```ts
const card = await (await fetch(`${office}/ask`, { method: 'POST', headers, body: JSON.stringify(spec) })).json()
let now = card
while (now.status === 'open') now = await (await fetch(`${office}/ask/${card.id}/wait?timeout=50`, { headers })).json()
if (now.answer?.choice === 'deploy') { /* ... */ }
```

**Conversations.** What admins DM the office bot goes to the programs whose entry says
`dms: true`, as `dm` events (`{ user, channel, message, text, attachments, at }`); the program
answers with `POST /dm`, replying to `dm.message`. A program keeps the last `cursor` it got from
`/events` and passes it as `after`; events are kept fourteen days.

**Posts.** `POST /post` with `{ text, key }` posts a message in the program's own channel (`channel`
in its entry), and the router gives it to whichever agent fits, as it does a person's. `POST /say`
is for a program that knows which agent it wants.

[The post office's README](../parts/post-office/README.md#programs-asking-people) has the whole API, with every detail.
airlock is a complete program that uses all of it: [programs/airlock](../programs/airlock/).

## Testing a program

The post office's tests run a whole office in memory: [parts/post-office/test/office.ts](../parts/post-office/test/office.ts)
is an office bot posting into the fake Discord of [parts/common/fake.ts](../parts/common/fake.ts),
and airlock's `FakeOffice` ([programs/airlock/src/office.ts](../programs/airlock/src/office.ts))
is the same API in memory. Put a program's tests beside its code; `bun test` runs them all.
