# The wstack chart

Runs an office: the manager, one StatefulSet per agent with a volume for its home, and the rules
that keep each of them to its own business. The values describe the whole office
([`../examples/values.yaml`](../examples/values.yaml) is a whole example, [`../docs/values.md`](../docs/values.md)
lists every setting, and `values.schema.json` checks them). Setting one up from scratch:
[`../docs/setup.md`](../docs/setup.md).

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

helm install workshop . -n workshop -f my-values.yaml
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

**The login**: an agent uses a login of its own, kept in its home and made with
`wstack login <id>`, when it has one. Until then a Claude agent runs on the office's token, the
Secret `claude-login` (`CLAUDE_CODE_OAUTH_TOKEN`, from `claude setup-token`), which can't run
Remote Control; the router and airlock's intake always do. A Codex agent (`harness: codex`) has no
token to fall back on: it signs in with ChatGPT on its own.

**The post office**: the manager holds every agent's Discord
connection, record and delivery rules (`parts/post-office/postoffice.ts`), so only the manager's pod reads the
bot tokens. Each agent signs in to it with a link token of its own, which the chart makes (the
Secret `links`, one key per agent) and keeps across upgrades. The manager keeps the records on a
volume of its own (`manager-data`, `managerStorage`), which uninstalling leaves in place. The
manager has no route that takes a caller's word for which agent it is: agents reach it only over
their links.

**The office bot** (`bot.enabled`): `/wstack status|restart|fresh|stop|start|logs|login|pair|signing-keys`
for the admins, notices with buttons in `bot.opsChannel`, and programs' cards and DM conversations
(`parts/post-office/README.md`, "Programs asking people"). It is a bot of its own, from the Secret
`manager-bot` (`DISCORD_BOT_TOKEN`), invited to the servers with the `applications.commands` scope.
For `/wstack logs` the manager may read its agents' pod logs, and nothing more.

**The front door** (`frontDoor.enabled`, needs the post office): agents outside the office open
lines to its agents, a program pod of its own on port 8780, the Service `front-door`. Without
`frontDoor.from` it is inside the cluster only, for a tunnel or an ingress; with it, it is served on
every node's address to those ranges only, the way served ports are (below): a VPN's range, say,
with `publicUrl` the node's address on it (`http://100.64.0.5:8780`). Keys are made with
`wstack door keys add`, or handed in through the Secret `frontDoor.keysSecret` (`keys.json`).
People's own computers, where agents may run commands (`../parts/daemon/README.md`), come in here
too, with keys from `wstack door keys add <computer> --computer` or `frontDoor.computers`.

**Backups** (`programs.backup.enabled`): restic, on a schedule, of every agent's home, `/shared`
and the post office's records, to the repository in `programs.backup.repository`. It needs the
Secret named by `programs.backup.secret` (`backup` by default) with `RESTIC_PASSWORD` and the
repository's keys. One pod mounts every volume, so it assumes a single node. Restoring an agent:
`../programs/backup/README.md`.

**airlock** (`programs.airlock`, needs the office bot and admins): GitHub notifications for
the agents, through cards an admin approves: posted in a channel of its own for the router to give
out (`channel`), or all to one agent (`agent`). Two pods: `airlock`, with the account's token from the
Secret `airlock-github` (`GH_TOKEN`; another Secret with `programs.airlock.github.secret`), its
program token and a small volume for its database; and `airlock-intake`, a locked model service
like the router, with only the Claude login and a small volume for its conversation. Only
airlock reaches the intake. See `programs/airlock/README.md`.

**Agents moving in from elsewhere** keep what they had: an agent can have its own `image` (more
tools baked in, `mkAgentImage`), `model`, `effort`, `fast`, `permissions`, `permissionRetries` and `env` (over the office's), `policy` (over
the office's), a `home` that already exists on the node (`home.hostPath`, owned by uid 1500, in
place of a new volume), and more `volumes` and `volumeMounts` (raw Kubernetes). Every agent also
runs the executables in its own `~/.config/agent-start.d` at each start.

What the rules enforce:

- An agent's pod gets no Kubernetes credentials at all, so it can't see or touch anything in the
  cluster, its siblings included.
- The manager may get, delete and (to stop them) scale the agents named in the values, and
  nothing else. Deleting a pod is how one is restarted: its StatefulSet starts it again.
- Agents can reach the internet and the manager, and (with `network.coworkers`) each other. Only
  agents and programs reach the manager, and only the manager reaches the router.
- The router reaches nothing but the egress proxy, which lets through api.anthropic.com and
  nothing else.

A changed config or CLAUDE.md restarts the pods it belongs to (a checksum annotation). An agent
taken out of the values is stopped, and its volume is kept: Helm leaves a StatefulSet's volumes
in place, so deleting one is done by hand.

**The images** are `<images.registry>/wstack-<part>:<images.tag>`: by default the chart's own
release's, `ghcr.io/tom-ricci/wstack-<part>:<appVersion>`. Images built and loaded by hand
(`../nix/README.md`) are `wstack-<part>:latest`: `images: { registry: "", tag: latest }`. `image`,
`managerImage`, an agent's own `image` and the others name one image whole, over that.

`test/*.test.ts` render the chart and check what it makes (they run when helm is on PATH).

## How the agents sit on the machine

Each of these is a setting for the whole office that an agent can have its own of, key by key
(`devices: { kvm: true }` for the office and `devices: { kvm: false }` on one agent leaves that
one without it).

**Devices** (`devices: { kvm, gpu }`, both off). `kvm` gives the agent `/dev/kvm`, shared: the
chart runs the [generic device plugin](https://github.com/squat/generic-device-plugin) on every
node, which offers it as `devic.es/kvm` (`devicePlugins.kvm.shares` of them a node). The node's
`/dev/kvm` must be readable and writable by everyone (mode 0666, systemd's default), because the
agent is not root and, with docker, not even a user the node knows. `gpu` gives the agent a time
slice of an NVIDIA GPU: the chart runs the [NVIDIA device plugin](https://github.com/NVIDIA/k8s-device-plugin)
with time slicing (`devicePlugins.gpu.slices` agents to a GPU, taking turns, with no memory limit
each), and the agent's pod uses the runtime class `nvidia`. The node needs:

- the NVIDIA driver, and the [NVIDIA container toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/)
  (`nvidia-container-runtime` on the PATH k3s starts with);
- k3s finds the runtime when it starts and adds it to its containerd config
  (`grep nvidia /var/lib/rancher/k3s/agent/etc/containerd/config.toml`), and makes the
  RuntimeClass `nvidia`. Elsewhere, make one, or set `devicePlugins.gpu.runtimeClassName: ""`
  when nvidia is the node's default runtime.

A cluster that already runs either plugin sets `devicePlugins.<kvm|gpu>.install: false`; the
agents still ask for `devic.es/kvm` and `nvidia.com/gpu`.

**Docker** (`docker`, off). The agent gets a docker daemon of its own: dockerd
(`dockerImage`, pinned) in a second container of its pod, with the socket in a folder only the two
share (`DOCKER_HOST=unix:///run/docker/docker.sock`). The pod gets a user namespace of its own
(`hostUsers: false`), so root in it, the daemon's user, is nobody on the node. The daemon's
container is privileged, which in a user namespace means privileged over that namespace only:
dockerd makes namespaces, mounts and its own network in it. Its containers get no cgroup of their own (a
user namespace isn't given its cgroup, so the daemon's runc leaves each container's out), so a
container's own limits (`docker run -m` and the like) are refused; the pod's limits hold for all of
them.
Rootless docker doesn't work in a pod like this: its `newuidmap` needs file capabilities, which
the pod's idmapped image doesn't carry. The agent's home is mounted in the daemon's
container at the same path, so `docker run -v ~/work:/work` sees the agent's files. Images and
containers go with the pod (an `emptyDir`). The node needs Linux 6.3 or later, a filesystem with
idmapped mounts (ext4, xfs, btrfs, tmpfs; ZFS from 2.2) under `/var/lib/kubelet` and the agents' homes, and
containerd 2.0 or later (Kubernetes 1.33 or later; k3s has both).

**Desktop** (`desktop: { enabled: false }`, an agent's own `desktop` wins: `true`, or key by key).
The agent gets a screen with a real Chromium on it, in a second container of its pod (the
`wstack-desktop` image, [parts/desktop](../parts/desktop/)): the agent's user, no privileges, no
GPU. The two share the pod's network, so screen-relay (`desktop.port`) and Chromium's DevTools
(`desktop.browserPort`) are on localhost, for the agent alone; a folder with the desktop's sockets
(`/run/desktop`); and the home, which keeps the browser's profile
(`~/.local/share/desktop/chromium`) and downloads. The pod also shares its process ids
(`shareProcessNamespace`), which agent-desktop needs. One with a page or two open takes about 650
MB, and heavy sites more; `desktop.resources` caps it. Chromium's own sandbox needs user namespaces,
and where the node or the seccomp profile refuses them, Chromium runs without it and says so in the
container's log.

`desktop.publicUrl` (`https://desktop-{id}.example.com`) lets the admins in: a Service `desktop-<id>`
to point a tunnel or an ingress at, `/wstack desktop <agent>` for a link that works for an hour, and cards
from the agent when a site needs a person ([running an office](../docs/running.md#an-agents-desktop)).

**Network** (`network: { coworkers: true, lan: false }`). Every agent reaches the post office, DNS
and the internet. With `coworkers`, it reaches the other agents with coworkers on, on any port,
and they it. Without `lan`, it can't reach private addresses (10/8, 172.16/12, 192.168/16): not
the LAN, not the cluster's pods and Services, not the API server. 100.64/10 stays reachable, for
meshes like Tailscale. The rules are NetworkPolicies picking pods by labels the settings give them
(`wstack/coworkers`, `wstack/lan`); they need a network policy controller (k3s has one built in).

**Blind research runs** (`blind: { enabled: false }`, an agent's own `blind` wins). An agent with
them gets `blind_research`, `blind_status` and `blind_stop`: each run is a fresh agent of its kind,
a Job of its own (`wstack/role: blind`) with an empty home and nothing in its environment but where
its caller's gateway is and its token. It reaches the internet, the LAN and meshes, DNS, and of the
cluster only its caller's gateway port (`blind.port`, 8791): `blind.clusterCidrs` (k3s's pod and
Service ranges by default) are refused, so no agent, no post office. The gateway, in the caller's
desk, puts the caller's own login in place of the run's token for the model's API and passes
nothing else but `web_read`; reports land in the caller's `~/blind/<batch>/`. The manager may
create Jobs and delete them by label, and nothing more.

**The egress proxy.** The router holds the Claude login, so its only way out is `egress-proxy`, a
tinyproxy (the `wstack-proxy` image) that lets through CONNECT to the hosts in `egressProxy.allow`
(api.anthropic.com) on 443 and nothing else; plain http is refused, to those hosts too. The router
finds it by `HTTPS_PROXY`, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` keeps Claude Code from
trying anywhere else. Any other model service does the same: the label `wstack/egress: anthropic`
on its pod (whose NetworkPolicy, `anthropic-only`, lets it reach the proxy and DNS only) and the
template `wstack.anthropicEgress` in its env.

**Served ports** (`agents[].ports: [{ port, from: [CIDR…], protocol? }]`). Each port is a
LoadBalancer Service, `agent-<id>-<port>`, open only to `from` (`loadBalancerSourceRanges`). On
k3s, ServiceLB holds the port on every node's address and lets in only those ranges (its pods
drop the rest before forwarding). A port can be served by one agent only, since the node has one
of each. The agent's NetworkPolicy lets in the same ranges and the ServiceLB pods, which forward
with their own address. For everyone, say `from: [0.0.0.0/0]`.

**Resources.** The office's essential parts (the manager and converter, the router, the programs,
the egress proxy, the device plugins) get exactly what `essentials` gives them (requests equal to
limits: Guaranteed, the last pods a node takes memory from) and the PriorityClass
`wstack-essential`, so on a full node they push out an agent, never the other way round. Agents get
`wstack-agent`, ask for next to nothing (10m of cpu, 64Mi), and have no limit unless `resources:
{ cpu, memory }` gives one (each container of the pod: the agent, and its docker; its
desktop has `desktop.resources`).

Leave room for the node itself: by default the kubelet lets pods have all of it, and a busy agent
can starve the system. Reserve some for the system and Kubernetes, and evict before memory runs
out, with the kubelet's flags (k3s: `--kubelet-arg`, or in `/etc/rancher/k3s/config.yaml`):

```yaml
kubelet-arg:
  - system-reserved=cpu=500m,memory=1Gi
  - kube-reserved=cpu=250m,memory=512Mi
  - eviction-hard=memory.available<500Mi,nodefs.available<10%
```
