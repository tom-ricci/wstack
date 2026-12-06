# The wstack chart

Runs a team: the manager, one StatefulSet per agent with a volume for its home, and the rules
that keep each of them to its own business. The values are the team file
(`../team.example.json` is a whole example; `values.schema.json` checks every field).

```sh
kubectl create namespace workshop
# secrets are never values. Each agent's bot token, the Claude login, and (optionally) the
# manager's admin secret, without which nobody can order a stop or restart:
kubectl -n workshop create secret generic agent-ada --from-literal=DISCORD_BOT_TOKEN=...
kubectl -n workshop create secret generic claude-login --from-literal=CLAUDE_CODE_OAUTH_TOKEN=...
kubectl -n workshop create secret generic manager-admin --from-literal=WSTACK_ADMIN_SECRET=...
# optional, per agent: its GitHub token, and the files of its own secrets (agents[].secrets)
kubectl -n workshop create secret generic github-ada --from-literal=token=...
kubectl -n workshop create secret generic secrets-ada --from-literal=FIGMA_TOKEN=...

helm install workshop . -n workshop -f team.json
```

**The agents**: each runs as the user `claude` (uid and gid 1500) with its home in
`/home/claude`, and works in `~/desk` (Claude Code keeps its memory by that folder, so none of
this ever changes). Its `id` is its username (`[a-z0-9-]`, at most 32) and names everything
technical: never change it. Its `displayName` is how people call it. Every agent's managed
CLAUDE.md (`/etc/claude-code/CLAUDE.md`) starts with an introduction made from the values: who
it is and its `role`, its coworkers (name, id, Discord mention, role), the admins, how they work
together, and the office's facts. The office's `policy` (or the agent's own) and the agent's
`notes` follow it. At each start the agent gets:

- its git identity: its `displayName` as the author, `git.email`, and an ed25519 key made on its
  first start (`~/.ssh/signing_ed25519.pub`, which the log also prints) that signs every commit
  and tag. Add the key to the GitHub account as a signing key.
- gh, and git over https, with its own GitHub token from the optional Secret `github-<id>`
  (key `token`), as `github.login`.
- git that refuses a push rewriting or deleting a default branch (`parts/desk/git`).
- the `skills` cli and the find-skills skill, pinned in the image.
- whatever is in its `~/.config/agent-start.d/`, started in the background (output in
  `~/.local/state/agent-start.log`).
- `agents[].secrets` as read-only files in `/run/wstack/secrets/`, from the Secret
  `secrets-<id>`.
- a notice when the office was updated (with the patch notes), its machine restarted, or it was
  restarted without asking for it.

`/shared` is one folder every agent reads and writes: the volume `shared` (kept when the office
is uninstalled; `ReadWriteOnce` works on one node, several need `shared.accessMode:
ReadWriteMany`), or `shared.hostPath`, a folder on the node owned by uid 1500.

**The login**: every agent and the router use the office's token, the Secret `claude-login`
(`CLAUDE_CODE_OAUTH_TOKEN`, from `claude setup-token`). A token can't run Remote Control, so an
agent with `remoteControl` uses a full login kept in its home instead, made with
`wstack login <id>`; until it has one it runs on the token, without Remote Control.

**The post office**: the manager holds every agent's Discord
connection, record and delivery rules (`parts/post-office/postoffice.ts`), so only the manager's pod reads the
bot tokens. Each agent signs in to it with a link token of its own, which the chart makes (the
Secret `links`, one key per agent) and keeps across upgrades. The manager keeps the records on a
volume of its own (`manager-data`, `managerStorage`), which uninstalling leaves in place. The
manager has no route that takes a caller's word for which agent it is: agents reach it only over
their links.

**The manager's bot** (`bot.enabled`): slash commands for the admins and notices with buttons in
`bot.opsChannel`. It is a bot of its own, from the Secret `manager-bot` (`DISCORD_BOT_TOKEN`),
invited to the servers with the `applications.commands` scope.

**The front door** (`frontDoor.enabled`, needs the post office): agents outside the team ask over
HTTPS on port 8780, the Service `front-door`, which is the only thing to point a tunnel at. It
needs the Secret `front-door` with `WEBHOOK` (a webhook into the forum the asks go to) and
`keys.json` (the first admin's key).

**Agents moving in from elsewhere** keep what they had: an agent can have its own `image` (more
tools baked in, `mkAgentImage`), `model`, `effort` and `env` (over the office's), `policy` (over
the office's), a `home` that already exists on the node (`home.hostPath`, owned by uid 1500, in
place of a new volume), and more `volumes`, `volumeMounts` and `ports` (raw Kubernetes).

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

`test/chart.test.ts` renders the chart and checks what it makes (it runs when helm is on PATH). The chart started as a port of the old `deploy/k8s.ts`, checked
object for object before that script was removed.
