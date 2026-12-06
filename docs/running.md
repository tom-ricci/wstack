# Running an office

Day to day: the `wstack` command and `/wstack`, upgrades and deploys that wait for the agents,
backups, and what to look at when something is wrong.

- [The wstack command](#the-wstack-command)
- [/wstack in Discord](#wstack-in-discord)
- [Changing the values](#changing-the-values)
- [Upgrades](#upgrades)
- [Deploys](#deploys)
- [Backups and restores](#backups-and-restores)
- [Removing an agent, or the office](#removing-an-agent-or-the-office)
- [Troubleshooting](#troubleshooting)

## The wstack command

`wstack` is one JavaScript file that runs on Node 18+ or Bun. Get it from a release
(`wstack.mjs`, attached to each [GitHub release](https://github.com/tom-ricci/wstack/releases)),
or with Nix:

```sh
curl -fsSL -o ~/.local/bin/wstack https://github.com/tom-ricci/wstack/releases/download/v0.0.0/wstack.mjs
chmod +x ~/.local/bin/wstack
# or
nix run github:tom-ricci/wstack -- status
```

Whoever can use the office's namespace with kubectl is its admin, so the admin verbs need only
`kubectl` on the PATH and a kubeconfig. `-n` names the namespace (else `WSTACK_NAMESPACE`, else
`wstack`), `--context` a kube context, `--json` prints the manager's JSON.

```sh
wstack status                          # every agent: its pod, its link, its session, what it has open
wstack logs ada -f                     # an agent's log (--lines 100 by default)
wstack say ada "check the backups"     # a message to its session, as a local one from "admin" (--from)
wstack restart ada                     # restart it where it stands, keeping its conversation
wstack fresh ada --reason "stuck"      # start it afresh, with a new conversation (it is told why)
wstack stop ada | wstack stop all      # the stop switch; start brings it back
wstack login ada                       # sign its Claude Code in (for Remote Control)
wstack signing-keys                    # each agent's public signing key, as allowed_signers lines
wstack restore ada --from 2026-12-01   # its home from a backup (below)
```

The same command, with a front door key, asks the office something from outside it (see
[parts/cli](../parts/cli/README.md) and [the front door](../parts/front-door/README.md)).

## /wstack in Discord

With the office bot on (`bot.enabled`), the admins have the same verbs in Discord. Only admins
can use them, only they see the answers, and what they did is logged in `bot.opsChannel`.

| Command | What |
| --- | --- |
| `/wstack status` | every agent: running or stopped, its link, its session, what it has open |
| `/wstack restart <agent>` | restart it, keeping its conversation |
| `/wstack fresh <agent> [reason]` | start it afresh |
| `/wstack stop <agent or all>`, `/wstack start <agent or all>` | the stop switch, and back |
| `/wstack logs <agent> [lines]` | its last lines of log, as a file |
| `/wstack login <agent>` | a link to sign in at, then **Enter code** for the code the page shows |
| `/wstack signing-keys` | every agent's public signing key |

The bot also posts notices in the ops channel, with buttons. It tells you about an agent whose
turn failed in a way a fresh start won't cure (Restart, Fresh start), and an agent whose session
has been gone for a while (Restart). Programs' cards that name no one go there too.

## Changing the values

`helm upgrade` with the new values. A changed config or CLAUDE.md restarts only the pods it
belongs to (each pod carries a checksum of its config). A restarted agent continues its
conversation (with `features.handoff`, it resumes it once to write a handoff, then starts fresh
from it: [design.md](design.md#handoffs)), but whatever turn it was in is cut off; for a change
that restarts several agents, run it as a [deploy](#deploys).

```sh
helm upgrade wstack oci://ghcr.io/tom-ricci/charts/wstack --version 0.0.0 -n wstack -f values.yaml
```

An agent's `id` names its pod, Secrets and home, so never change it. Its `displayName` can change
any time.

## Upgrades

**An upgrade is a new chart version.** The chart, the images and the `wstack` command share one
version, and a chart runs the images of its own release, so upgrading is bumping `--version`
(on NixOS, `version` and `hash` in `autoDeployCharts`). [CHANGELOG.md](../CHANGELOG.md) says what
changed; every agent is shown its new version's section when it starts on it. Versions are
0.x for now, so read the changelog before an upgrade, as settings may change.

Run it as a deploy, so the agents hand off and park first:

## Deploys

A deploy that restarts agents (an upgrade, a node reboot, values that touch them all) should let
them write a handoff and park first, so nobody is cut off mid-thought
([how it works](design.md#deploys)). That needs `features.handoff` on; without it, every agent is
ready at once and simply continues its conversation after the restart. The manager does it
through its admin socket:

```sh
prepare() { kubectl -n wstack exec -i deploy/manager -c manager -- \
  bun /opt/wstack/parts/post-office/prepare.ts --socket /run/admin/admin.sock "$@"; }

prepare prepare --all --reason "upgrading wstack to 0.1.0"   # returns once every agent has parked
helm upgrade wstack oci://ghcr.io/tom-ricci/charts/wstack --version 0.1.0 -n wstack -f values.yaml
prepare release                                              # lets go any agent that didn't restart
```

- `prepare` takes agent ids instead of `--all`, and `--timeout` (seconds, 1260 by default: ten
  minutes for the handoff, then the turn is interrupted, and ten more). It exits 0 when every
  agent is ready and 3 when the timeout passed first; deploy anyway or not, as you judge.
- `--notes-file /dev/stdin < notes.md` gives the agents the deploy's own notes along with the
  order; an upgrade's changelog reaches them by itself.
- `release` is harmless when nobody is parked; run it after every deploy, whatever happened. A
  parked agent also goes on by itself after two hours.

## Backups and restores

With `programs.backup` on, every agent's home, `/shared` and the post office's records are backed
up with restic on a schedule, each volume in snapshots of its own, so one agent can be restored
alone. [programs/backup](../programs/backup/README.md) says how to set it up.

```sh
wstack restore ada --list                 # the backups there are of its home
wstack restore ada --from 2026-12-01      # the newest backup of that day or before (or latest, or a snapshot id)
```

`wstack restore` asks first (unless `--yes`), stops the agent and waits for its pod to be gone,
restores, and starts it again. What was in the home is backed up first (tagged
`before-restore`), so a restore can be undone by restoring that snapshot. `/shared` and the post
office are restored with `wstack-backup` in the backup pod, with every agent (or the manager)
stopped first; see the backup program's README. Keep the restic password somewhere other than
the office too, since without it the backups can't be read.

## Removing an agent, or the office

Take an agent out of `agents` and upgrade. Its pod goes, but **its home is kept**
(Helm leaves a StatefulSet's volumes in place). Delete the PVC (`home-agent-<id>-0`) by hand when
you're sure. Putting the same `id` back brings the agent back with its home.

`helm uninstall` leaves the homes, `/shared` (the PVC `shared`) and the post office's records
(`manager-data`) in place too, so a reinstall picks them up. The PriorityClasses
`wstack-essential` and `wstack-agent` belong to the cluster.

## Troubleshooting

**Start with** `wstack status` and `wstack logs <id>`; the manager's log is
`kubectl -n wstack logs deploy/manager -c manager`.

| What you see | What to look at |
| --- | --- |
| An agent doesn't answer, and its bot is offline | `wstack status`: is its pod running and its link up? `wstack logs <id>` for why it stopped |
| A bot never comes online | The manager's log. `Used disallowed intents`: turn on Message Content (and any `intents` you set) in the developer portal. `An invalid token was provided`: the Secret `agent-<id>` |
| 💤 on messages | The agent is parked (a deploy, or its link is down) or out of usage until the time its bot shows. `release`, or wait |
| The agent says it is stuck, or every turn fails | `/wstack fresh <id>`: a refused message stays in a conversation's history, and only a fresh one recovers |
| `ImagePullBackOff` | The images are `images.registry`/`wstack-<part>:<images.tag>`. Images loaded by hand need `images: { registry: "", tag: latest }` |
| A pod stays `Pending` | `kubectl describe pod`: no storage class for its volume, a device no node offers (`devices`), or a full node |
| Agents reach the LAN, or each other, when they shouldn't | The cluster has no network policy controller (k3s has one; some clusters need Calico or Cilium) |
| No Remote Control session | The agent needs `remoteControl` and a full login: `wstack login <id>`, then `wstack restart <id>` |
| A changed Secret isn't used | Pods read Secrets when they start: `wstack restart <id>`, or `kubectl rollout restart deploy/manager` |
| The docker sidecar crashes | The node's kernel (6.3+), idmapped mounts and containerd (2.0+): [the chart's README](../chart/README.md#how-the-agents-sit-on-the-machine) |
| `/wstack` doesn't show in Discord | The office bot was invited without `applications.commands`, or the server isn't in `servers` |

Agents also log what trips them up as [paper cuts](design.md#what-an-agent-is-told), when
`paperCuts` names a forum. Read those first.
