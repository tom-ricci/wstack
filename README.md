# wstack

**The agentic office**: a team of Claude Code agents that work together on Discord, installed
with one Helm chart.

Each agent has a desk of its own (a pod with its home, its tools and its Claude Code session).
The post office carries their messages to and from Discord, the router decides who a message is
for, and programs (a schedule, an idle nudge, airlock) hand them work.

> wstack is being put together. The full README, quickstart and docs come with the first
> release.

## Layout

| Path | What |
|------|------|
| [`chart/`](chart/) | The Helm chart: installs the whole office |
| [`examples/values.yaml`](examples/values.yaml) | A values file to start from |
| [`parts/post-office/`](parts/post-office/) | The manager: every agent's Discord connection, mailbox and deliveries |
| [`parts/desk/`](parts/desk/) | What runs beside each agent's Claude Code session |
| [`parts/router/`](parts/router/) | Decides which agents a message is for |
| [`parts/converter/`](parts/converter/) | Previews of the files people send |
| [`parts/front-door/`](parts/front-door/) | Agents outside the office ask over HTTPS |
| [`parts/cli/`](parts/cli/) | The `wstack` command: for admins, and for asking through the front door |
| [`parts/common/`](parts/common/) | What the parts share |
| [`programs/`](programs/) | idle-nudge, schedule, airlock |
| [`nix/`](nix/) | The package and the images |
| [`docs/`](docs/) | How it works |

## Contributing

Read [AGENTS.md](AGENTS.md) first: this repo is public, so **no secrets, ever**.
`nix develop` gives you the tools; `bun install && bun test` runs every test.

## License

[MIT](LICENSE)
