# wstack docs

Start with [setup.md](setup.md) to build an office, then [adding-an-agent.md](adding-an-agent.md)
for each agent you add. [running.md](running.md) covers the day to day.

## Setting up and running

- [setup.md](setup.md): what an office needs before `helm install` (a cluster, a Discord bot for
  each agent and one for the office, a Claude login, the Secrets), the install itself, and NixOS.
- [adding-an-agent.md](adding-an-agent.md): one new agent, all the way to fully working: its bot,
  where it can talk, its model login, GitHub with signed commits, its own secrets and tools, and
  how to check each one.
- [running.md](running.md): the day to day. The `wstack` command and `/wstack`, upgrades that
  wait for the agents, patch notes, backups, and what to look at when something is wrong.
- [values.md](values.md): every value the chart takes. It's generated from
  `chart/values.yaml` and its schema by `bun scripts/values-doc.ts`, so don't edit it by hand.

## How it works

- [design.md](design.md): the goal (working with agents over Discord the way you would with
  people) and how the parts get there.
- [security.md](security.md): what each part holds, what it can reach, and what that protects
  against.
- [transport.md](transport.md): the one interface a chat app goes through, for adding a chat app
  other than Discord.
- [programs.md](programs.md): writing a program (a watcher, a schedule, a CI hook) that sends
  agents messages or asks people questions.

## Elsewhere in the repository

- [chart/README.md](../chart/README.md): the Helm chart, and how the agents sit on the machine
  (docker, /dev/kvm, GPUs).
- [nix/README.md](../nix/README.md): building the images, and agent images with more tools.
- [parts/post-office/README.md](../parts/post-office/README.md): the post office and the office
  bot.
- [assets/](assets/README.md): the logo and brand files.
