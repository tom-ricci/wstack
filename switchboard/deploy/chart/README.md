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

The chart is a port of `../k8s.ts`, and `bun ../chart-check.ts [team.json]` renders both and
compares every object (`test/chart.test.ts` runs it when helm is on PATH). It differs on purpose
in two places: it makes no Namespace (Helm installs into the release's), and its pods carry the
checksum annotation.
