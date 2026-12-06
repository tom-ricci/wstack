# airlock

A safe path from untrusted outside events to approved work. Design and threat model:
[DESIGN.md](DESIGN.md).

## Status

| Step | State |
|------|-------|
| Intake isolation proven | ✅ |
| GitHub adapter (notifications → envelopes) | ✅ v1 |
| Intake agent: one persistent locked-down session for events + operator chat | ✅ |
| Approval logic (owner-only, hash-bound, editable prompt; tested) | ✅ v1 |
| Discord bot: cards, review modal, GitHub+intake pipeline | ✅ v1 |
| Executor wake-up (`wait-approved`) | ✅ stopgap |

## Setup

Requires [Bun](https://bun.sh) and the [GitHub CLI](https://cli.github.com/)
logged in as the bot account.

```bash
bun install                       # dev-only: typescript + bun types
mkdir -p ~/.config/airlock
cp config.example.json ~/.config/airlock/config.json   # then fill in real IDs
```

## Usage

```bash
bun src/cli.ts poll-github           # one poll of the bot's notifications
bun src/cli.ts poll-github --loop    # keep polling (respects X-Poll-Interval)
bun src/cli.ts envelopes [--all]     # list envelopes
bun src/cli.ts show <id>             # one envelope as JSON
bun src/cli.ts intake                # feed new GitHub envelopes to the intake session
bun src/cli.ts proposals [--all]     # list proposals
bun src/cli.ts proposal <id>         # exact payload + hash
bun src/cli.ts approved              # approved items waiting for the executor
bun src/cli.ts take <approval-id>    # executor claims one approved item (exactly once)
bun src/cli.ts done <approval-id> <note>  # executor records it as finished
bun test
bun run typecheck
```

There is deliberately no approve/deny command — decisions only come from an owner's
Discord interaction. See DESIGN.md → Approval mechanics / Hardening.

State lives in `~/.local/share/airlock/airlock.db`. The intake needs its own Claude
token in `~/.config/airlock/intake.token` (from `claude setup-token`) — never the
main credentials file.
