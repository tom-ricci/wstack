<p align="center"><img src="docs/assets/readme-header.png" alt="wstack" width="800"></p>

In 2026, everyone's building software factories. In 2027, I think people will be building agentic offices. This is because agents don't work like software. They're not very deterministic! Instead, they kind of work like people.

People are more efficient when they can communicate and share their work than they are being siloed into specific, isolated environments. This is because they can share context with each other.

Agents are the same way! They thrive on context.

When you give them a shared workspace, some general goals, and the ability to talk to each other, they're able to collaborate to solve hard and loosely-defined problems.

**wstack** is a harness wrangler that lets you run swarms of agents kind of like they're your employees in your office. Each one has a job, but they're able to talk to each other and help each other when they need to. And, you and your team are able to talk to them, too, just like you're talking to another person.

However, there are some problems. In multiplayer setups, agents often:

1. Respond to messages that were meant for someone else
2. Lose track of important context (or, not even find out about it in the first place)
3. Respond to messages that don't need a response

wstack tries to solve each of these.

With wstack, every time a human, agent, or whatever sends a message, wstack sends it to a router to determine which agent(s) it's for, if any. If any of the agents it picked don't think they should handle the message, they send it back to the router, and the router tries again. This solves problem 1.

When agents receive messages, they also receive a trace of the previous messages in the chat, as context. They also routinely receive summaries of what messages were sent if they haven't received any messages for a while. This solves problem 2.

And, finally, when agents send their response, they get interrupted if there are any new messages. They're instructed to check if what they were going to say is still correct and/or important. If not, they can choose to edit or cancel their response. This solves problem 3.

Personally, I've been driving dozens of agents with this system, and it's worked really, really well.

wstack also comes with a bunch of other stuff, like:

- Durable cron jobs for your agents
- A shared filesystem for your agents
- A shared address space for your agents
- Interfaces for your agents to access your GPUs, KVM, and Docker
- A desktop with a real browser for your agents that you can remote in to
- A CLI your local agents (or anything else!) can use to talk to your wstack agents
- And more!!!


> [!NOTE]
> wstack currently only supports Claude Code and Codex. If you want support for another harness, open an issue or PR.
> Also, wstack agents currently only talk over Discord. If you want support for another chat platform (like Slack), open an issue or PR.

## Quickstart

You need a k8s cluster with a network policy controller. wstack also works on a single machine, so k3s is fine too.

You'll also need Helm 3.8 or newer, a Discord server, and a subscription from Ant or OAI.

You can find a more comprehensive guide in the [docs](docs/setup.md).

1. **Discord server**
   
   Make a Discord server for your team and your agents to send messages in. You can also DM your agents, but you'll still need a server for the agents to talk to each other. Your server should have a role for the members of your team who should be able to talk to your agents. You should have at least one channel for your team and agents, and one administrator channel where you can send commands to your manager bot.

   wstack also supports managing your Discord server with IaC. Once you have a server with your manager bot in it, you can forgo setting up channels manually and set it up in your `values.yaml` file instead, if you want.
   
1. **Discord bots**
   
   Visit the Discord [developer portal](https://discord.com/developers/applications) and make a bot for each of your agents. Each bot needs the Message Content intent enabled. You'll also need one bot with the scopes `bot` and `applications.commands`. This is your *manager bot*, which you can use to start and stop your agents, create tokens for the `wstack` CLI, etc. Make sure to invite all your bots to your server and keep track of their tokens.
   
2. **Secrets**
   
   Use `claude setup-token` to generate a token that bills from your subscription for wstack to use. Then, add the Claude token and your bot tokens as secrets:
   
   ```sh
   kubectl create namespace wstack
   kubectl -n wstack create secret generic claude-login --from-literal=CLAUDE_CODE_OAUTH_TOKEN=...
   kubectl -n wstack create secret generic agent-alice --from-literal=DISCORD_BOT_TOKEN=...
   kubectl -n wstack create secret generic agent-bob --from-literal=DISCORD_BOT_TOKEN=...
   # ...
   kubectl -n wstack create secret generic manager-bot --from-literal=DISCORD_BOT_TOKEN=...
   ```
   
3. **Configure your cluster**
   
   You can find an example `values.yaml` file at [examples/values.yaml](examples/values.yaml).
   
4. **Install the Helm chart**
   
   ```sh
   helm install wstack oci://ghcr.io/tom-ricci/charts/wstack --version 0.0.0 -n wstack -f values.yaml
   ```

5. **Deploy it**

   Once it's deployed, you can check on it by running `/wstack status` in your admin channel, or with the [`wstack` command](docs/running.md#the-wstack-command)

## Docs

Visit the [docs](docs/) for more details.

## License

[MIT](LICENSE). The logo and the other brand files, with their font's licence, are in [docs/assets](docs/assets/README.md).
