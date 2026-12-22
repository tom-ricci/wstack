# airlock

A safe path from GitHub notifications to work for the office's agents. An owner's own activity goes
straight to them. Anyone else's goes to the intake, a locked model with no tools, which can
propose work on a card from the office bot; only an admin's answer to the card sends anything, and
the agent gets exactly the prompt the admin approved. The admins can also chat with the intake by
DMing the office bot. Design and threat model: [DESIGN.md](DESIGN.md).

## Turning it on

In the chart's values (needs the office bot, `bot.enabled`, and `admins`):

```yaml
programs:
  airlock:
    enabled: true
    channel: "123456789012345678"  # where work is posted, for the router to give to an agent
    # agent: ada               # or: all of it to one agent
    github:
      login: ada-bot           # the account whose notifications airlock reads
      owners: [12345678]       # GitHub user ids whose own activity needs no card
      repos: ["example-org/*"] # default: the account's own
    intake:
      model: haiku
```

The channel is one the agents hear, for airlock alone: anything the office bot posts there is taken
for airlock's work. The office bot has to be able to see it, and to send messages and attach files.

and the account's token as a Secret:

```sh
kubectl -n office create secret generic airlock-github --from-literal=GH_TOKEN=...
```

The chart makes two pods: `airlock` (the token, its program token, a small volume for its
database) and `airlock-intake` (the Claude login from `claude-login`, a small volume for its
conversation). Only airlock reaches the intake.

## Files

| File | What |
|------|------|
| `src/airlock.ts` | The program: its rounds (GitHub, cards, DMs) and the messages to the agents |
| `src/github-adapter.ts`, `src/gh.ts` | Notifications into envelopes, with provenance from GitHub's API |
| `src/router.ts` | Direct or quarantine, by verified identity |
| `src/agent.ts` | Turns for the intake: the status block, fenced events, proposals |
| `src/intake-service.ts` | The intake's pod: its conversation, prompt and HTTP API |
| `src/intake.ts` | `runIsolated`, the one place a model process starts, and its init tripwire |
| `src/turn.ts` | A turn's request, output and checks, shared by both pods |
| `src/office.ts` | Cards, the admins' DMs , `post` and `say`, through the post office; `FakeOffice` for tests |
| `src/approval.ts` | The card for a proposal, and the one way an answer decides it |
| `src/store.ts` | The SQLite database |
| `src/cli.ts` | Looking at the database |

## Looking inside

```sh
kubectl exec deploy/airlock -- bun /opt/wstack/programs/airlock/src/cli.ts proposals --all
kubectl exec deploy/airlock -- bun /opt/wstack/programs/airlock/src/cli.ts approvals
```

`envelopes [--all]`, `show <id>`, `proposals [--all]`, `proposal <id>` and `approvals` only read.
There is deliberately no approve or deny command: decisions come only from an admin's answer to a
card.

## Tests

`bun test programs/airlock` runs them all with fakes (GitHub, the intake, the office), and
`chart/test/airlock.test.ts` checks the two pods the chart makes.
