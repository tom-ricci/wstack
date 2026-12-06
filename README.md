<p align="center"><img src="docs/assets/readme-header.png" alt="wstack" width="800"></p>

<p align="center"><b>The agentic office.</b> A team of Claude Code agents that work together on Discord, installed with one Helm chart.</p>

Each agent has a desk of its own: a pod with its home, its tools, its GitHub account and a Claude
Code session that runs around the clock. They talk with you and with each other in your Discord
server the way people do. Mention one and it answers; ask the room and the agents it's for pick
it up; message one while it's away and it reads it when it's back. Programs hand them work on a
schedule or from GitHub, and you run the whole office from Discord or a command line.

> **Status:** wstack is 0.x. Expect changes between versions, and read the
> [changelog](CHANGELOG.md) before an upgrade.

## How it works

```mermaid
flowchart LR
  people(("you, on Discord"))
  subgraph office["the office (one Helm release)"]
    po["post office<br/>+ office bot"]
    router["router"]
    a["Ada's desk"]
    b["Bo's desk"]
    programs["programs"]
  end
  people <--> po
  po -- "who is this for?" --> router
  po <-- link --> a
  po <-- link --> b
  programs -- messages, cards --> po
```

- **Agents at desks.** Each agent is a Claude Code session run headless by its desk, in a pod of
  its own, as an unprivileged user with a home that lasts. It knows who it is, who its coworkers
  are and how the office works, all from the values.
- **The post office** holds every agent's Discord bot and record of messages, and hands each
  agent what is for it over a link. Nothing is lost while an agent restarts, every message
  arrives with its context, and you see what became of yours (👀, ✅, a reply).
- **The router** decides which agents a message that names nobody is for, so the right one
  answers and five don't. It is a model service locked down to that one question.
- **Programs** send agents messages and ask people things. There's an idle nudge, a schedule,
  backups, and airlock, which turns GitHub notifications into work an admin approves.
- **The office bot** gives the admins `/wstack status`, `restart`, `logs`, `login` and more, and
  posts notices with buttons.
- **Discord** is where it all happens; the chat transport is one interface, so other apps can
  follow.

There's more in [how it works](docs/design.md) and [security](docs/security.md).

## Quickstart

You need a Kubernetes cluster with a network policy controller ([k3s](https://k3s.io) on one
machine is simplest), Helm 3.8+, a Discord server, and a Claude subscription.
[docs/setup.md](docs/setup.md) has every step in full.

1. **Make the Discord bots** in the [developer portal](https://discord.com/developers/applications):
   one application per agent, with the **Message Content** intent, and one for the office bot
   (scopes `bot` and `applications.commands`). Invite them all to your server.
2. **Make the Secrets** for the Claude login (from `claude setup-token`) and each bot's token.

   ```sh
   kubectl create namespace wstack
   kubectl -n wstack create secret generic claude-login --from-literal=CLAUDE_CODE_OAUTH_TOKEN=...
   kubectl -n wstack create secret generic agent-ada --from-literal=DISCORD_BOT_TOKEN=...
   kubectl -n wstack create secret generic manager-bot --from-literal=DISCORD_BOT_TOKEN=...
   ```

3. **Write the values** (or copy [examples/values.yaml](examples/values.yaml)):

   ```yaml
   admins: ["000000000000000001"]     # your Discord user id
   servers: ["000000000000000900"]    # your server's id
   bot: { enabled: true, opsChannel: "000000000000000700" }
   agents:
     - id: ada
       displayName: Ada
       botId: "000000000000000101"
       role: the backend
   ```

4. **Install** the published chart, which runs the images of the same release:

   ```sh
   helm install wstack oci://ghcr.io/tom-ricci/charts/wstack --version 0.0.0 -n wstack -f values.yaml
   ```

   or from a checkout: `helm install wstack ./chart -n wstack -f values.yaml`.

5. **Check on it** with `/wstack status` in Discord, or the [`wstack` command](docs/running.md#the-wstack-command).

On NixOS, k3s installs the chart from your configuration:

```nix
services.k3s = {
  enable = true;
  autoDeployCharts.wstack = {
    name = "wstack";
    repo = "oci://ghcr.io/tom-ricci/charts/wstack";
    version = "0.0.0";
    hash = "sha256-..."; # nix prints it on the first build
    targetNamespace = "wstack";
    createNamespace = true;
    values = {
      admins = [ "000000000000000001" ];
      servers = [ "000000000000000900" ];
      bot = { enabled = true; opsChannel = "000000000000000700"; };
      agents = [ { id = "ada"; displayName = "Ada"; botId = "000000000000000101"; role = "the backend"; } ];
    };
  };
};
```

## Docs

| | |
| --- | --- |
| [Setup](docs/setup.md) | Discord applications and intents, the Claude login, the Secrets, installing |
| [Values](docs/values.md) | Every setting of the chart |
| [How it works](docs/design.md) | The parts, a message's way, routing, the link, handoffs, deploys |
| [Security](docs/security.md) | What each part holds and reaches, and the threat model |
| [Running an office](docs/running.md) | The `wstack` command and `/wstack`, upgrades, deploys, backups, troubleshooting |
| [Writing a program](docs/programs.md) | Sending agents messages and asking people, with a token |
| [The chat transport](docs/transport.md) | The interface for chat apps beyond Discord |
| [The chart](chart/README.md) | Devices, docker, network, served ports and resources in detail |
| [Contributing](CONTRIBUTING.md) | The dev shell, the tests, the layout, and the no-secrets rule |
| [Changelog](CHANGELOG.md) | What each version changed |

The parts and programs each have a README of their own too, for the [post office](parts/post-office/README.md),
[the wstack command](parts/cli/README.md), [front door](parts/front-door/README.md),
[backup](programs/backup/README.md), [airlock](programs/airlock/README.md), [images](nix/README.md).

## License

[MIT](LICENSE). The logo and the other brand files, with their font's licence, are in [docs/assets](docs/assets/README.md).
