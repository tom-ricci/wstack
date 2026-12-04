# The switchboard chart

Runs a team: the manager, one StatefulSet per agent with a volume for its home, and the rules
that keep each of them to its own business. The values are the team file
(`../team.example.json` is a whole example; `values.schema.json` checks every field).

```sh
kubectl create namespace workshop
# secrets are never values. Each agent's bot token, the Claude login, and (optionally) the
# manager's admin secret, without which nobody can order a stop or restart:
kubectl -n workshop create secret generic agent-ada --from-literal=DISCORD_BOT_TOKEN=...
kubectl -n workshop create secret generic claude-login --from-literal=CLAUDE_CODE_OAUTH_TOKEN=...
kubectl -n workshop create secret generic manager-admin --from-literal=SWITCHBOARD_ADMIN_SECRET=...

helm install workshop . -n workshop -f team.json
```

**The post office** (on unless `postOffice: false`): the manager holds every agent's Discord
connection, record and delivery rules (`src/postoffice.ts`), so only the manager's pod reads the
bot tokens. Each agent signs in to it with a link token of its own, which the chart makes (the
Secret `links`, one key per agent) and keeps across upgrades. The manager keeps the records on a
volume of its own (`manager-data`, `managerStorage`), which uninstalling leaves in place. With
`postOffice: false`, each agent holds its own bot token and record, as before.

**The manager's bot** (`bot.enabled`): slash commands for the admins and notices with buttons in
`bot.opsChannel`. It is a bot of its own, from the Secret `manager-bot` (`DISCORD_BOT_TOKEN`),
invited to the servers with the `applications.commands` scope.

**The front door** (`frontDoor.enabled`, needs the post office): agents outside the team ask over
HTTPS on port 8780, the Service `front-door`, which is the only thing to point a tunnel at. It
needs the Secret `front-door` with `WEBHOOK` (a webhook into the forum the asks go to) and
`keys.json` (the first admin's key).

**Agents moving in from elsewhere** (nexus's docker containers, say) keep what they had: an agent
can have its own `image` (more tools baked in, `mkAgentImage`), `env` (over the team's: model,
effort...), `policy` (Claude Code's managed CLAUDE.md, over the team's), a `home` that already
exists on the node (`home.hostPath`, in place of a new volume), and more `volumes`, `volumeMounts`
and `ports` (raw Kubernetes: a shared folder, a docker socket, a port to serve). Every agent also
runs the executables in its own `~/.config/agent-start.d` at each start.

What the rules enforce:

- An agent's pod gets no Kubernetes credentials at all, so it can't see or touch anything in the
  cluster, its siblings included.
- The manager may get, delete and (to stop them) scale the agents named in the values, and
  nothing else. Deleting a pod is how one is restarted: its StatefulSet starts it again.
- Agents can reach the internet and the manager. They can't reach each other, and nothing but
  the agents can reach the manager.

A changed config or CLAUDE.md restarts the pods it belongs to (a checksum annotation). An agent
taken out of the values is stopped, and its volume is kept: Helm leaves a StatefulSet's volumes
in place, so deleting one is done by hand.

`test/chart.test.ts` renders the chart and checks what it makes, with and without the post office
(it runs when helm is on PATH). The chart started as a port of the old `deploy/k8s.ts`, checked
object for object before that script was removed.
