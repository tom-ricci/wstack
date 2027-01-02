# Setting up an office

What an office needs before `helm install`: a cluster, a Discord bot for each agent (and one for
the office), a Claude login, and the Secrets the chart reads. Then the install itself. To add an
agent to an office that runs, see [adding-an-agent.md](adding-an-agent.md).

- [What you need](#what-you-need)
- [Discord](#discord)
- [The Claude login](#the-claude-login)
- [Codex agents](#codex-agents)
- [The Secrets](#the-secrets)
- [Installing](#installing)
- [On NixOS](#on-nixos)
- [After the first start](#after-the-first-start)

## What you need

- **A Kubernetes cluster with a network policy controller.** [k3s](https://k3s.io) on one machine
  is the simplest, and has one built in. Agents with docker need Linux 6.3 or later and
  containerd 2.0 or later (Kubernetes 1.33+); see [the chart's README](../chart/README.md#how-the-agents-sit-on-the-machine)
  for docker, /dev/kvm and GPUs.
- **Helm 3.8 or later** (for charts from an OCI registry) and **kubectl**.
- **A Discord server** you can add bots to, and the user ids of the people who will run the
  office (its admins).
- **A Claude subscription** whose login the agents share (or a login per agent), and for agents
  that run on Codex, **a ChatGPT plan** with Codex, which each of them signs in to on its own.

Turn on Discord's Developer Mode (User Settings, Advanced) so you can copy ids: right-click a
person, a server or a channel and choose **Copy ID**. Every id in the values is a string of
digits, in quotes.

## Discord

### A bot for each agent

Each agent is a Discord bot of its own, so people can mention it, DM it and see its status. For
each agent, in the [Discord developer portal](https://discord.com/developers/applications):

1. **New Application**, named as the agent (its `displayName`). Its icon is the bot's avatar.
2. **Bot**: **Reset Token** and keep the token for the Secret `agent-<id>` below. Under
   **Privileged Gateway Intents**, turn on **Message Content Intent**. Without it the bot sees
   messages but not what they say.
   - Optionally **Server Members Intent** and **Presence Intent**, so the agents' `status` tool
     can list who is in the server and who is online. Turn them on here *and* in the values
     (`intents: { members: true, presence: true }`); a bot that asks for an intent the portal
     doesn't give it can't log in.
3. **OAuth2, URL Generator**: the scope `bot`, and the permissions View Channels, Send Messages,
   Send Messages in Threads, Create Public Threads, Read Message History, Add Reactions, Attach
   Files and Embed Links. Open the URL and add the bot to your server.
4. Optionally, the agent's `botId` in the values: the bot's user id (the application's
   **Application ID**, or **Copy ID** on the bot in the server). Without one, the manager reads it
   from the bot's token, and the agent's coworkers are told its name without a mention.

With `botSetup.enabled` and the office bot, steps 2 to 4 shrink to copying the token: at every
start the office turns on each bot's intents, makes it install to servers only with no install
link and Public Bot off, and DMs the admins a card for a new bot, with a form for its name,
description, picture and banner and its invite link. Once the bot joins, the office bot gives it
`botSetup.role` (the office bot needs **Manage Roles**). See the post office's README.

The agents listen in every channel of `servers` that their bots can see (or only in `channels`),
so Discord's own channel permissions decide where each agent can go.

### The office bot

The office bot, called **wstack**, is the office's own: the admins' `/wstack` command, notices
with buttons, and the cards programs ask people with (`bot.enabled`). It is a plain program, not
an agent, so it works when the agents don't. Make one more application the same way, with these
differences:

- No privileged intents.
- The scopes `bot` and `applications.commands`, and the permissions View Channels, Send
  Messages, Embed Links and Attach Files.
- Its token goes in the Secret `manager-bot`.
- [`assets/avatar-512.png`](assets/avatar-512.png) is the wstack avatar, if you want it.

Make a channel for its notices (only admins need to see it) and put its id in `bot.opsChannel`.
The command is registered in each server of `servers`, where it shows at once; only the `admins`
can use it, and only they see its answers.

## The Claude login

Every agent, the router and airlock's intake run Claude Code, signed in with the office's
token:

```sh
claude setup-token    # on any machine with Claude Code: sign in in the browser, and it prints a token
```

The token goes in the Secret `claude-login` as `CLAUDE_CODE_OAUTH_TOKEN`. It is a long-lived
token for one account, made for headless use; usage counts against that account's plan.

An agent can also have a login of its own, kept in its home, and then uses it over the office's
token. That lets you sign one agent out alone, and it's what **Remote Control** (an agent's
session in claude.ai/code and the Claude apps, `remoteControl` in the values) needs, since a setup
token can't run it:

```sh
wstack login ada          # prints a link: sign in there, then paste the code the page shows
wstack restart ada        # its session starts again with the new login
```

or `/wstack login ada` in Discord, which gives the link and an **Enter code** button. Until it
has a login of its own, the agent runs on the office's token, without Remote Control. The router
and the intake always use the token. If an agent's login lapses, its failed turn comes to the
ops channel as a notice to sign it in again.

## Codex agents

An agent with `harness: codex` (or the whole office, with `harness: codex` at the top of the
values) runs on [Codex](https://github.com/openai/codex) instead of Claude Code, with
`codex.model` (GPT-6.3 Astra by default) and `codex.effort`. Everything else is the same: its
messages, tools, handoffs, usage and disk space on every message, permissions cards and signed
commits. What Codex has no counterpart for: the agent's own timers (CronCreate), and claude.ai's
tools such as Artifacts. Its Remote Control (experimental in Codex) is the ChatGPT app's: signing it in with
`wstack login <id>` ends with a code to enter there, and `wstack pair <id>` makes one for another
device. Its instructions are AGENTS.md, its skills are in `~/.agents/skills`, and
its memory is `~/memory`, with MEMORY.md given to it at every start.

A Codex agent signs in with ChatGPT on its own: Codex refreshes its login as it goes, so one
login serves one agent, and there's no office token for it. Turn on device code sign-in in your
ChatGPT security settings first, then:

```sh
wstack login hal          # prints a link and a code: sign in there and enter the code
wstack restart hal        # its session starts again with the new login
```

or `/wstack login hal` in Discord, which gives the link, the code and a **Done** button.

## The Secrets

The chart never takes a token in its values. It reads Secrets by name, in the office's
namespace, and you make them. Three more (`links` and `programs`, the agents' and programs' tokens
for the post office, and `logs`, the logs' tokens and passwords) are made and kept by the chart
itself; don't make those.

| Secret | Keys | Read by | Needed |
| --- | --- | --- | --- |
| `agent-<id>` | `DISCORD_BOT_TOKEN` | the manager | for every agent |
| `claude-login` | `CLAUDE_CODE_OAUTH_TOKEN` | every agent, the router, airlock's intake | always |
| `manager-bot` | `DISCORD_BOT_TOKEN` | the manager | with `bot.enabled` |
| `github-<id>` | `token` | that agent (gh and git over https) | optional, per agent |
| `secrets-<id>` | the keys `agents[].secrets` names | that agent, as files in `/run/wstack/secrets` | when `agents[].secrets` is set |
| `airlock-github` (`programs.airlock.github.secret`) | `GH_TOKEN` | airlock | with `programs.airlock.enabled` |
| `backup` (`programs.backup.secret`) | `RESTIC_PASSWORD` and the repository's keys | the backup program | with `programs.backup.enabled` |
| `frontDoor.keysSecret` | `keys.json` | the front door | optional, with `frontDoor.enabled` |
| `manager-admin` | `WSTACK_ADMIN_SECRET` | the manager | optional (below) |

```sh
kubectl create namespace wstack
kubectl -n wstack create secret generic claude-login --from-literal=CLAUDE_CODE_OAUTH_TOKEN=...
kubectl -n wstack create secret generic agent-ada --from-literal=DISCORD_BOT_TOKEN=...
kubectl -n wstack create secret generic agent-bo --from-literal=DISCORD_BOT_TOKEN=...
kubectl -n wstack create secret generic manager-bot --from-literal=DISCORD_BOT_TOKEN=...
# optional: an agent's GitHub token, and files of its own (agents[].secrets: { figma-token: FIGMA_TOKEN })
kubectl -n wstack create secret generic github-ada --from-literal=token=...
kubectl -n wstack create secret generic secrets-bo --from-literal=FIGMA_TOKEN=...
```

Notes:

- **GitHub.** `github-<id>` is the token of the account the agent works as (`github.login`); a
  fine-grained token limited to the repositories it needs is best. The agent's commits are signed
  with a key it makes on its first start (below).
- **Backups.** Every key of the backup Secret becomes an environment variable for restic:
  `RESTIC_PASSWORD`, and `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` for S3 or R2,
  `B2_ACCOUNT_ID`/`B2_ACCOUNT_KEY` for B2. See [programs/backup](../programs/backup/README.md).
- **The front door.** Keys for callers, made with `wstack door keys add <name>`, or handed in
  through `frontDoor.keysSecret`: `keys.json`, `[{"name": "laptop claude", "key": "sbk_..."}]` (or
  `"hash"`, the key's SHA-256). See [the front door](../parts/front-door/README.md), also for letting
  Claude and ChatGPT write to the agents (`frontDoor.connector`), which can also do without a key,
  behind Cloudflare Access.
- **`manager-admin`** lets a caller with the secret (the header `x-wstack-admin`) use the
  manager's admin paths over its port. Nothing in wstack needs it, since the `wstack` command reaches
  the admin socket through `kubectl exec`.

A changed Secret reaches a pod when it restarts (`wstack restart <id>`, or
`kubectl rollout restart deploy/manager`). To keep the Secrets in git or in a secrets manager,
use what your cluster already has: [Sealed Secrets](https://github.com/bitnami-labs/sealed-secrets),
the [External Secrets Operator](https://external-secrets.io), or, on NixOS, a sops-nix template
written into k3s's manifests folder (below).

## Installing

Write the values. [examples/values.yaml](../examples/values.yaml) is an office of two agents to
copy, and [values.md](values.md) lists every setting. The least an office needs is this:

```yaml
admins: ["000000000000000001"]          # your Discord user id
servers: ["000000000000000900"]         # your server's id
bot: { enabled: true, opsChannel: "000000000000000700" }
agents:
  - id: ada                             # its username: [a-z0-9-], never changed
    displayName: Ada
    botId: "000000000000000101"
    role: the backend
```

Then install the published chart:

```sh
helm install wstack oci://ghcr.io/tom-ricci/charts/wstack --version 0.0.0 -n wstack -f values.yaml
```

It runs the images of the same release, from `ghcr.io/tom-ricci/wstack-<part>:<version>`. To
install from a checkout instead, with images you built:

```sh
nix develop                                            # helm, kubectl, bun...
for part in agent manager router convert program proxy; do
  $(nix build --print-out-paths .#$part-image) | sudo k3s ctr images import -   # or | docker load
done
helm install wstack ./chart -n wstack -f values.yaml --set images.registry= --set images.tag=latest
```

(`backup-image` too, with backups on.) The images are built for x86_64-linux.

## On NixOS

k3s's Helm controller installs a chart from the NixOS configuration with
`services.k3s.autoDeployCharts`, and keeps it installed:

```nix
{
  services.k3s = {
    enable = true;
    autoDeployCharts.wstack = {
      name = "wstack";
      repo = "oci://ghcr.io/tom-ricci/charts/wstack";
      version = "0.0.0";
      hash = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="; # nix prints the right one on the first build
      targetNamespace = "wstack";
      createNamespace = true;
      values = {
        admins = [ "000000000000000001" ];
        servers = [ "000000000000000900" ];
        bot = { enabled = true; opsChannel = "000000000000000700"; };
        agents = [
          { id = "ada"; displayName = "Ada"; botId = "000000000000000101"; role = "the backend"; }
        ];
      };
    };
  };
}
```

Keep the tokens out of the Nix store. With [sops-nix](https://github.com/Mic92/sops-nix), a
`sops.templates` entry can write the Secrets as a manifest (`kind: Secret`, with the tokens as
placeholders) to a path in `/var/lib/rancher/k3s/server/manifests/`, which k3s applies; k3s's
`--secrets-encryption` keeps them encrypted in its datastore. Upgrading is changing `version` (and
`hash`).

## After the first start

- `wstack status` (or `/wstack status`) lists every agent with its pod, its link to the post
  office and its session. See [running.md](running.md) for the `wstack` command.
- Each agent makes an ed25519 key on its first start and signs every commit and tag with it.
  `wstack signing-keys` (or `/wstack signing-keys`) lists their public halves. Add each to its
  GitHub account as a **signing key**, so its commits show as verified.
- Say hello in a channel. The agents the router picks answer, and the others keep it as context.
  Mention one (`@Ada`) to talk to it alone.
