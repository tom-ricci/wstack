# Security

What each part of an office holds, what it can reach, and what that protects against. The rules
are Kubernetes objects the chart makes, so `helm template` shows every one of them.

- [The threat model](#the-threat-model)
- [What each part holds and reaches](#what-each-part-holds-and-reaches)
- [Who can tell an agent what](#who-can-tell-an-agent-what)
- [The locked model services](#the-locked-model-services)
- [airlock's approvals](#airlocks-approvals)
- [Docker in a user namespace](#docker-in-a-user-namespace)
- [An agent's desktop](#an-agents-desktop)
- [Secrets](#secrets)
- [What is not covered](#what-is-not-covered)
- [Reporting a vulnerability](#reporting-a-vulnerability)

## The threat model

**What is worth protecting:** the agents' Discord bots, the Claude login, each agent's GitHub
token and signing key, what is in the agents' homes and `/shared` (private code among it), and
the cluster the office runs on.

**Who is trusted:** the admins (their Discord accounts: a message from an admin's account is that
admin), and whoever administers the cluster (they can read every Secret and exec into every
pod). Nothing else is: not members, not the agents, not the models.

**What an attacker can do:**

- **Anyone in the Discord server** can post. A stranger (not in `admins`, `members` or a member
  role) is recorded and never delivered or shown to an agent, so a stranger's text never reaches
  a model, routing included.
- **Members** can talk to agents and ask them for work, but can't approve anything.
- **Anyone on the internet** can put text where an agent will read it: a web page, an issue, a
  pull request, a file. That is prompt injection, and it is **not** assumed solvable, since an agent
  may be steered by what it reads. The office limits what a steered agent can do, by what its pod
  holds and reaches.
- **Anyone on GitHub** can write to an account airlock watches; their text only ever reaches a
  model with no tools, and work only happens after an admin approves it.
- **Anyone who can send a file** to an agent has it parsed by the converter.
- **Outside agents with a front door key** can open lines to the office's agents and read what is
  written on their own lines. What they write reaches an agent as a `cli`'s: a peer's request,
  never an approval, under the same loop check and hourly limit as agents talking among themselves.
  An app signed in to the [connector](../parts/front-door/README.md#for-claude-and-chatgpt-the-connector)
  is such a caller, also when its person signed in through Cloudflare Access: their email is then the
  caller's name, and no more than that. Its company sees what goes over its lines.
- **A computer's key** (`wck_`, for its [daemon](../parts/daemon/README.md)) lets its holder pose as
  that computer: see the commands agents send it, with the admins' messages that go along, and answer
  them. It can't open lines.
- **An agent that a computer's owner lets in** can run commands there as the owner, if the computer's
  own check lets each one through. The check is on that computer, by its owner's settings, and is not a
  sandbox. Where it isn't sure, an admin of the office may allow the command on a card that shows all of it,
  unless the owner turned that off; what the owner denies stays denied. If the owner turns conversations on, it can also have the owner's Claude Code work there: that
  runs in auto mode, with a rule that an agent's messages authorize nothing. The manager says which agent asks and what the admins said, so a manager taken over could
  forge both.

## What each part holds and reaches

Every container runs with privilege escalation off and every capability dropped, with two
exceptions: the backup pod and the docker daemon (below). The manager, which holds every bot
token, runs as a user of its own (65532), never root; the converter runs as nobody. The NetworkPolicies need a policy controller in the
cluster (k3s has one); without one they do nothing.

| Part | Holds | Reaches | Reached by |
| --- | --- | --- | --- |
| **agent** (`agent-<id>-0`) | its link token, the office's Claude token (or its own full login, for Remote Control), its GitHub token, its `secrets-<id>` files, its signing key, its home and `/shared` | the manager's link port, DNS, the internet except private ranges; with `network.lan`, private ranges too; with `network.coworkers`, the other coworkers on any port. 100.64/10 (meshes) stays reachable | coworkers (with `network.coworkers`), and the `from` ranges of its `ports` |
| **manager** (post office, office bot) | every agent's bot token and link token, the programs' tokens, the office bot's token, every mailbox's record and the lines, and with `logs.enabled` its token for the logs. No Claude login | the router, the converter, the logs' collector on 8770, DNS, HTTPS anywhere (Discord, and the Kubernetes API) | agents and programs on 8765 |
| **front door** | the callers' and computers' keys and the connector's tokens (hashes), and its program token. No bot token, no Claude login | the manager's 8765, DNS; with `frontDoor.connector.access`, the egress proxy, for Access's signing keys | on 8780: `frontDoor.from` (and k3s's ServiceLB pods), or anywhere in the cluster without it. With `frontDoor.connector`, also on 8781 (its MCP server and sign-in only): the internet, through your tunnel or ingress |
| **converter** | nothing of its own: the files it is handed | nothing at all (not even DNS) | only the manager, on 8767 |
| **router** | the Claude token | the egress proxy and DNS | only the manager |
| **egress proxy** | nothing | HTTPS (CONNECT on 443) to `egressProxy.allow` (and the Access team's domain, with `frontDoor.connector.access`), and DNS | pods labelled `wstack/egress: anthropic`, and the front door with `frontDoor.connector.access` |
| **programs** (idle nudge, schedule) | their program token | the manager's port and DNS | nothing |
| **airlock** | the watched account's GitHub token, its program token, its database | the manager, its intake, HTTPS on the internet | nothing |
| **airlock's intake** | the Claude token, its one conversation | the egress proxy and DNS | only airlock |
| **logs** (the collector) | a token per agent and the manager's, to know whose lines it is sent; the store's writing password | the store on 8123, DNS | the agents and the manager, on 8770 |
| **logs' store** (ClickHouse) | every agent's transcripts: what each was sent, said, ran and got back; every mailbox's messages, and what the office did | nothing at all | the collector and the agents in `logs.readers`, on 8123 |
| **backup** | the restic password and repository keys; every home, `/shared` and the post office's volume mounted | anywhere (its repository) | nothing |

**Kubernetes credentials.** No agent, program or service gets any, and their pods mount no
service account token. The manager alone has one, bound to a Role that may get, delete and scale only the
pods and StatefulSets of the agents named in the values (deleting a pod is how one is restarted),
and read only their logs. It can't read Secrets.

**The converter** parses untrusted files (documents with MarkItDown, audio and video with
whisper.cpp and ffmpeg) and is the part most exposed to a malicious file, so it runs alone: a pod
of its own, as nobody, on a read-only filesystem with a scratch folder, with no service account
token and no way out at all (the file comes in the request, the preview goes back in the answer).
Only the manager reaches it. A file that broke it would find no Secret, no credential and no
network. Turn it off with `convert.enabled: false` if you want no previews.

**The admin socket.** The manager's admin verbs (stop, restart, fresh, login...) are on a
Unix socket inside its container. Being allowed to `kubectl exec` into the manager is being an
admin, and no port is opened for them. (The optional Secret `manager-admin` also lets them over
the port, with the header `x-wstack-admin`.)

## Who can tell an agent what

- **Every message says who it is from**, as the platform verifies it. `sender_role` is `admin`,
  `member` or `agent`, and local messages carry the program's name, which the post office takes
  from its token, never from the message. Agents are told a coworker's message is a peer's
  request, never an admin's approval, and that local messages are automated.
- **Only admins approve.** Permission prompts, plan approvals, airlock's cards and the office
  bot's buttons and `/wstack` answer only to the user ids in `admins`, checked in code. A role
  never makes anyone an admin. Whoever can give a member role in Discord decides who is a member,
  so keep Manage Roles away from people who shouldn't.
- **An agent can only send** to chats it listens in and to DMs with people on the team, and won't
  upload the files its tokens were read from.
- **What checks an agent's actions** is the chart's `permissions`. With `bypass` (the default)
  nothing does: an agent's pod is its sandbox, and what it can do is what the pod holds and
  reaches. `auto` has the harness's own reviewer allow or block each action (Claude Code's
  classifier, or Codex's auto-review of anything leaving its sandbox: the network, and writes
  outside the agent's home, `/shared` and `/tmp`), and asks the admins what it can't decide.
  `ask` asks the admins before every action. Whatever the mode, a ChatGPT app's tool that writes
  asks the admins first, unless the values name that tool (`codex.allowedAppTools`, empty unless
  you fill it in). Whether a tool writes is what its app says of it. A reviewer is a model and can be talked round, so `auto` narrows what an
  agent does unasked; it doesn't replace the pod as the boundary.
- **Trying again never approves anything.** A flagged step goes back to the agent up to
  `permissionRetries` times before an admin is asked, and each new version is checked like any
  other. It does give an agent more goes at a check that can be mistaken; the agent is told not to
  disguise a step, and each time is in its desk's log. `permissionRetries: 0` asks at once.

## The locked model services

The router and airlock's intake hold the Claude login and read untrusted text, so they are built
to be useless to anyone who steers them:

- They run Claude Code with **no tools**, no MCP servers, nothing from the machine's settings, and
  a system prompt of their own, so they can only answer.
- They **own their instructions**. The router service takes a message and a roster and answers
  with agent ids; the manager keeps only ids it knows. It can't be asked anything else.
- Their **only way out is the egress proxy**, which lets through HTTPS to api.anthropic.com and
  nothing else (not plain http, not other hosts), and only the manager (or airlock) can reach
  them. A steered model can say something wrong; it can't send anything anywhere.

## airlock's approvals

airlock turns GitHub notifications into work for one agent without untrusted text ever causing an
action on its own ([design and threat model](../programs/airlock/DESIGN.md)):

- An owner's own activity (by verified GitHub user id) goes straight to the agent. Anyone else's
  goes to the intake, which can only propose work.
- A proposal becomes a card from the office bot, written by code from what GitHub verified, with
  the intake's summary fenced as untrusted. Only an admin's answer counts; Review lets them edit
  the prompt.
- The approved payload is hashed when the card is made, and an answer counts only if it still
  matches. The agent gets exactly the prompt the admin approved, through the post office.
- airlock's database is on a volume only its pod mounts, and no agent can reach airlock or its
  intake, so an agent can't forge an approval.

## Docker in a user namespace

An agent with `docker` gets a docker daemon beside it, in a pod with a user namespace of its own
(`hostUsers: false`), so uid 0 in the pod, the daemon's user, is an unprivileged uid on the node.
The daemon's container is privileged, which in a user namespace means privileged over that
namespace only (dockerd makes namespaces, mounts and its own network). Its containers have no
cgroup of their own (the daemon's runc leaves it out, since the pod's user namespace isn't given
its cgroup), so a container's own limits are refused, but the pod's limits hold for all of them. Its images and containers go with the pod. The node needs Linux 6.3+, idmapped
mounts on its filesystems, and containerd 2.0+.

## An agent's desktop

An agent with `desktop` gets a browser and a screen in a second container of its pod, as the
agent's own user with no privileges. Take the two as one: they share the home, the network and the
processes, so the container is there for its image, not as a wall.

- **The agent can use every login in the browser,** and read its cookies from the profile in its
  home, which backups of the home hold too (encrypted). Sign it in only to accounts it may act as.
- **A page is a stranger's text,** like any other an agent reads. What stands between a page and an
  account is the agent's instructions: anything that posts, sends, deletes, pays or changes
  settings needs an admin's OK first. Nothing in code enforces that.
- **Nothing outside the pod reaches it,** unless `desktop.publicUrl` is set. screen-relay and
  Chromium's DevTools listen on localhost only, and ask for no token there, so whatever runs in the
  pod can use them.
- **With `desktop.publicUrl`, screen-relay listens on the pod's address too,** and takes nothing
  without its token, from the pod either. The token stays in the pod and is new each time the desktop
  starts. An admin gets a grant made with it: control, an hour at most. It's in the
  link's fragment, which browsers don't send to a server, but whoever has the link gets in until it
  ends, used before or not, so the bot shows it only to the admin who asked. The Service is open to anything in the
  cluster, for the tunnel or ingress: put a login in front of the public name.
- **DevTools is never served,** with or without it.
- **The admins' cards** carry a picture of the whole screen, taken by the desk, through Discord. It is
  removed from the card once it's answered.
- **Chromium saves no passwords** (a managed policy), and keeps its own sandbox where the node
  lets it have user namespaces.

## Secrets

- **The chart never takes a secret in its values.** It reads Secrets by name
  ([setup.md](setup.md#the-secrets)), so tokens are in neither the values nor the Helm release.
  The two it makes itself, `links` and `programs` (random 40-character tokens, kept across
  upgrades), are in the Helm release record, which only those who can read Secrets in the
  namespace can read anyway.
- Tokens reach pods as read-only files (mode 0400, or 0440 for the agent's group) or as
  environment variables (`CLAUDE_CODE_OAUTH_TOKEN`, `GH_TOKEN`, the backup's keys).
- Every agent has the office's Claude token in its environment. An agent with Remote Control
  keeps a full login in its home and drops the token.
- Front door keys are stored as SHA-256 hashes; a new key is shown once. So are the tokens the
  connector gives an app for a key, and revoking the key ends them.
- Keep Secrets encrypted at rest: k3s's `--secrets-encryption`, or your cluster's equivalent.
- This repository holds no secrets, ids or hostnames, and its examples use placeholders
  ([CONTRIBUTING.md](../CONTRIBUTING.md)).

## What is not covered

- **A steered agent can misuse what it holds.** An agent that read a malicious page can push with
  its GitHub token, post with its bot (where it listens), use the Claude login, or send what is in
  its home and `/shared` to the internet. Give each agent the narrowest GitHub token that works,
  keep `network.lan` off, and keep secrets an agent doesn't need out of its pod.
- **Coworkers reach each other.** With `network.coworkers` (on by default), one agent can reach
  whatever its coworkers serve on their pods, and `/shared` is everyone's. Turn it off per agent
  for one that shouldn't.
- **The office bot is trusted to say who clicked**: Discord's signature on an interaction isn't
  checked again downstream.
- **The backup pod** can read and write every home; it runs as root with only the capabilities to
  read every file and put owners back (`DAC_READ_SEARCH`, `DAC_OVERRIDE`, `CHOWN`, `FOWNER`), and
  nothing reaches it. Whoever holds the restic password can read every backup.
- **The logs hold what the agents saw** (`logs.enabled`, off by default): people's private
  conversations with them (DMs, and lines with agents outside the office), every message in the
  channels they are in, private code, and any secret one printed. Well-known kinds of
  credentials are taken out before a line is kept, which is a net and not a promise. An agent
  sends only as itself and reads nothing back; one in `logs.readers` reads everyone's, so a
  steered reader can leak everyone's. Name few, or none.
- **Cluster administrators** can read everything; an office is as safe as its cluster.

## Reporting a vulnerability

Please report it privately through GitHub's **Report a vulnerability** (the repository's
Security tab), not in an issue.
