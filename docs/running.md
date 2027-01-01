# Running an office

Day to day: the `wstack` command and `/wstack`, upgrades that wait for the agents, patch notes,
backups, and what to look at when something is wrong.

- [The wstack command](#the-wstack-command)
- [/wstack in Discord](#wstack-in-discord)
- [An agent's desktop](#an-agents-desktop)
- [Changing the values](#changing-the-values)
- [Upgrades](#upgrades)
- [Agents being stopped](#agents-being-stopped)
- [Patch notes](#patch-notes)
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
wstack restart ada                     # restart it: it finishes its turn and hands off first
wstack fresh ada --reason "stuck"      # start it afresh, with a new conversation (it is told why)
wstack stop ada | wstack stop all      # the stop switch; start brings it back
wstack login ada                       # sign it in with a login of its own (Claude, or ChatGPT for Codex)
wstack pair hal                        # a code that pairs another device with a Codex agent's Remote Control
wstack desktop ada                     # a link that opens its desktop, once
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
| `/wstack status` | every agent: running or stopped, its link, its session, what it has open, when its login runs out |
| `/wstack restart <agent>` | restart it, keeping its conversation |
| `/wstack fresh <agent> [reason]` | start it afresh |
| `/wstack stop <agent or all>`, `/wstack start <agent or all>` | the stop switch, and back |
| `/wstack logs <agent> [lines]` | its last lines of log, as a file |
| `/wstack login <agent>` | a link to sign in at, then **Enter code** for the code the page shows (for a Codex agent: a link and a code to enter there, then **Done**) |
| `/wstack pair <agent>` | a code to enter in the ChatGPT app, pairing another device with a Codex agent's Remote Control (the first comes with `/wstack login`) |
| `/wstack desktop <agent>` | a link that opens its desktop, once, to watch it or to sign it in to a site ([below](#an-agents-desktop)) |
| `/wstack signing-keys` | every agent's public signing key |

The bot also posts notices in the ops channel, with buttons. It tells you about an agent whose
turn failed in a way a fresh start won't cure (Restart, Fresh start), and an agent whose session
has been gone for a while (Restart). Programs' cards that name no one go there too.

**Logins run out.** An agent's own Claude login runs out on a fixed date, however
much it is used, and only a person can make another. The agent may work on for a few hours after
that, then every turn fails. The bot DMs the admins five days before, one day
before and once it has passed, with a button that starts the sign-in. The office's token, API keys
and Codex logins have no such date, so nobody is warned about those.

## An agent's desktop

An agent with `desktop` works in a browser of its own ([parts/desktop](../parts/desktop/)). To get
in yourself, set `desktop.publicUrl` to a pattern such as `https://desktop-{id}.example.com`, and
point each agent's name at the Service `desktop-<id>` on port 8792, with a tunnel or an ingress that
does https and WebSockets. Put a login of your own in front (Cloudflare Access, say): a link
lasts an hour at most, but whoever has it gets in until then.

- **You ask:** `/wstack desktop <agent>`, or `wstack desktop <id>`.
- **The agent asks:** a card in every admin's DMs, with a picture of its screen. One kind says a site
  needs a login, a captcha or a decision: **Open desktop**, do it there, then **Done**. The other
  asks before the agent posts, sends, deletes, pays or changes settings: **Approve** or **Deny**.
  The agent hears the answer as a message, even if it restarted meanwhile. The picture is removed
  from the card once it's answered.

A link works for up to an hour, with the mouse and keyboard, and switching tabs or losing the
connection doesn't use it up. After a reload, or a login in front that comes between, open the same
link again. The agent can still use the web page while you have the controls, so tell it
to wait if that matters.

Sign in to each site once: the browser keeps it. Without `publicUrl` nobody gets in, and an agent can
only use what needs no login.

## Changing the values

`helm upgrade` with the new values. A changed config or CLAUDE.md restarts only the pods it
belongs to (each pod carries a checksum of its config), and an agent being restarted finishes its
turn and hands off first ([below](#agents-being-stopped)).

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
0.x for now, so read the changelog before an upgrade, as settings may change. Nothing else is
needed: the agents whose pods change hand off as they are stopped.

## Agents being stopped

However an agent's pod is stopped (an upgrade or new values that change it, `wstack restart`,
`kubectl delete pod`, a node drained or shut down), the agent finishes the turn it is in and
writes a handoff first, so nobody is cut off mid-thought ([how it works](design.md#agents-being-stopped)).
Kubernetes waits for it up to the pod's grace period, `shutdownSeconds` (1260 by default: half for
the turn running, then it is interrupted, and the rest for the note). Nothing has to be run before
or after: it works the same with `helm upgrade`, k3s's helm-controller, Flux or Argo CD. Only
agents whose pods change are stopped; an upgrade that changes only the manager leaves them working.

- It needs `features.handoff`. Without it, an agent stops at once, and its next pod continues the
  conversation (the turn it was in is cut off).
- `wstack stop` is the stop switch, and doesn't wait: the pod goes within 15 seconds, and its next
  start resumes the conversation once to have the handoff written.
- **Reboots:** a node only waits for its pods when the kubelet's graceful node shutdown is on. On
  k3s: `--kubelet-arg=shutdown-grace-period=22m --kubelet-arg=shutdown-grace-period-critical-pods=1m`,
  and systemd's `InhibitDelayMaxSec` at least as long (logind's, in `/etc/systemd/logind.conf`), or
  a reboot cuts the agents off like a crash would. Each then resumes once after the reboot to write
  its handoff.

## Patch notes

With `bot.announcements` set to a channel, the office bot posts there, once each, what changed:
the [CHANGELOG.md](../CHANGELOG.md) section of every version the office moves to, and the
office's own `patchNotes`, numbered notes of what its operator changed:

```yaml
patchNotes:
  - n: 6
    text: Verity has the GPU too now, time-sliced with Beastbot's.
```

Every agent is also handed each note once, as a local message from `wstack` (and is shown the
changelog by its desk after an update). Number the notes upward and never renumber one; old ones
can be dropped from the list. The post office remembers what it posted (`announced.json` in its
folder), so a note goes out once even across restarts.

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

## Logs

With `logs.enabled`, the office keeps what every agent's session writes down (what it was sent,
said, ran and got back, with tokens, speed, cost and errors) in a ClickHouse of its own, and what
the office itself does: each message and what became of it, and the router's decisions. What is
already in the agents' homes and the post office's record goes in on the first start. Each agent asks it about
itself with `wstack-logs`. Those in `logs.readers` ask about everyone, and so can you, in the pod of one:

```sh
kubectl -n wstack exec -it agent-ada-0 -- wstack-logs "SELECT model, count() AS responses, round(avg(tokens_per_second)) AS speed FROM responses GROUP BY model"
kubectl -n wstack exec -it agent-ada-0 -- wstack-logs "SELECT program, count() AS times FROM missing_programs WHERE asked_for GROUP BY program ORDER BY times DESC"
kubectl -n wstack exec agent-ada-0 -- wstack-logs report > logs.html   # a page of charts
```

[parts/logs](../parts/logs/README.md) has the tables, more questions, and what is left out. Read
[what the logs hold](security.md#what-is-not-covered) before naming a reader.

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
| 💤 on messages | The agent is parked (its pod is being stopped, or its link is down) or out of usage until the time its bot shows. Wait; `wstack status` says which |
| The agent says it is stuck, or every turn fails | `/wstack fresh <id>`: a refused message stays in a conversation's history, and only a fresh one recovers |
| `ImagePullBackOff` | The images are `images.registry`/`wstack-<part>:<images.tag>`. Images loaded by hand need `images: { registry: "", tag: latest }` |
| A pod stays `Pending` | `kubectl describe pod`: no storage class for its volume, a device no node offers (`devices`), or a full node |
| Agents reach the LAN, or each other, when they shouldn't | The cluster has no network policy controller (k3s has one; some clusters need Calico or Cilium) |
| No Remote Control session | The agent needs `remoteControl` and a login of its own: `wstack login <id>`, then `wstack restart <id>`. A Codex agent also needs your phone paired (the code comes at the end of `wstack login <id>`; `wstack pair <id>` makes another), and its log says `remote control: connected` once Codex has enrolled its login |
| "isn't signed in" notice, or an agent that says so | The agent's own login lapsed (or a Codex agent was never signed in): `wstack login <id>`, then `wstack restart <id>` |
| A changed Secret isn't used | Pods read Secrets when they start: `wstack restart <id>`, or `kubectl rollout restart deploy/manager` |
| An agent says its desktop is gone, or a site shows as boxes or won't load | `kubectl -n <namespace> logs agent-<id>-0 -c desktop`: it starts itself again when a part of it ends, and says which didn't start |
| The docker sidecar crashes | The node's kernel (6.3+), idmapped mounts and containerd (2.0+): [the chart's README](../chart/README.md#how-the-agents-sit-on-the-machine) |
| `/wstack` doesn't show in Discord | The office bot was invited without `applications.commands`, or the server is neither in `servers` nor the server of `bot.opsChannel` or `bot.announcements` |

Agents also log what trips them up as [paper cuts](design.md#what-an-agent-is-told), when
`paperCuts` names a forum. Read those first.
