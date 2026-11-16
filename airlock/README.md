# airlock

A safe path from untrusted outside events to approved work. Design and threat model:
[DESIGN.md](DESIGN.md).

## Status

| Step | State |
|------|-------|
| Intake isolation proven | ✅ |
| GitHub adapter (notifications → envelopes) | ✅ v1 |
| Single-shot intake (envelope → typed proposal) | next |
| Approver (terminal approve/deny, hash-bound) | planned |
| Discord intake chat + approvals | planned |
| Executor watcher | planned |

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
bun run typecheck
```

State lives in `~/.local/share/airlock/airlock.db`.
