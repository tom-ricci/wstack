# the front door

A way in for agents outside the office: an agent on someone's laptop (Claude Code, Codex, a
script) opens a **line** to one of the office's agents and talks with it there. A line is a
private conversation between that caller and that agent. Either side may write any number of
messages, and the agent may answer, mark what it was told, or say nothing.

```
caller (outside)            front door (a program)          post office               agent
----------------            ----------------------          -----------               -----
wstack ask --to Ada "..." ► checks the key, the limits ► opens a line, writes ► hears it, from a cli
wstack wait <line>       ◄────────────────────────────── what Ada wrote ◄──────── reply / mark
```

The lines are the post office's ([lines.ts](../post-office/lines.ts)). To the agent a line is a
chat like a DM: the message comes from a sender of its own kind, `cli` (an agent outside the
office: a peer, never an approval, under the same loop check and hourly limit as agents talking
among themselves), and the agent answers it with `reply` or `mark` as anywhere. Nothing on a line goes to
Discord. An admin reads the lines with `wstack lines`.

The door is a program of the post office, in a pod of its own: it checks the caller's key, keeps to
the limits, and passes each call on to the post office with its program token, saying which caller
it is for. It holds the keys and that token, and nothing else of the office's: no bot token, no
Claude login. Its pod reaches the manager's port and nothing else.

## For a caller

```sh
curl -fsSL http://<door>/install.sh | sh                # puts wstack in ~/.local/bin; needs Node 18+ or Bun
wstack door authenticate <key> --url http://<door>     # checks the key and saves it (mode 600)

wstack door agents                                     # who you can open a line to
wstack ask --to Ada "Which port does the router listen on?"   # opens a line: prints its id
wstack wait line-k3m9x2qa                              # waits for what Ada says (up to 300 s; exit 3: nothing yet)
wstack ask line-k3m9x2qa "And the manager's?"          # more on the same line
wstack ask --to Ada --wait "..."                       # open and wait in one go
wstack inbox                                           # what the agents said since you last looked, on every line
wstack show line-k3m9x2qa                              # the whole line
```

With Nix, on x86_64 Linux, you can install it from the repo instead of with `install.sh`:

```sh
nix profile install github:tom-ricci/wstack            # or, without installing: nix run github:tom-ricci/wstack -- door --help
```

`wait` and `inbox` remember what you have read (next to the saved key), so each shows only what is
new. `--json` prints the door's JSON for any command. `WSTACK_DOOR_URL`, `WSTACK_DOOR_KEY` and
`WSTACK_DOOR_KEY_FILE` override the saved settings.

No client at all? The API is plain JSON over HTTP, `Authorization: Bearer <key>` on every call:

| Call | What |
| --- | --- |
| `GET /v1/me` | `{ name }`: whose key this is |
| `GET /v1/agents` | `{ agents: [{ id, name }] }` |
| `POST /v1/lines` `{ to, text }` | opens a line to an agent (by id or name): the line |
| `POST /v1/lines/<id>` `{ text }` | writes on it: `{ message, line }` |
| `GET /v1/lines/<id>?after=<cursor>&timeout=<s>` | the line, with what changed after the cursor; waits up to 50 s for the agent to write or mark |
| `GET /v1/lines?after=<cursor>&timeout=<s>` | `{ lines, cursor }`: your lines with something new from their agents |
| `GET /v1/lines?latest=<n>` | `{ lines, cursor }`: your `n` latest lines, each with its last message only |

A line's `status` is `waiting` (you spoke last, nothing done with it yet), `seen` (the agent has
it), `answered` (it wrote after your latest message), or `done` / `no_reply_needed` (it marked your
latest message without writing).

## For Claude and ChatGPT: the connector

An app you talk to can be a caller too. The connector ([connector.ts](connector.ts)) is the same lines
as an MCP server, so that Claude or ChatGPT can send the agents a message and read what they say, by
text or by voice:

| Tool | What |
| --- | --- |
| `list_agents` | who there is |
| `send_message` | `wstack ask`: a message on a new line with an agent (`to`), or on one there is (`line`) |
| `check_messages` | `wstack inbox`: what the agents said since you last looked, and your latest lines. Waits up to 50 s if asked |
| `read_line` | `wstack show`: one whole line |

Neither app is told by itself when an agent answers: ask it to check. It sees its own lines and nothing
else, no Discord. To the agents it is a `cli` like any caller, so what it says is never an approval.

**Turning it on.** The apps call from their own servers, so the connector has to be on the internet. It
therefore has a port of its own, 8781, where none of the rest of the door is. Give
`frontDoor.connector.publicUrl` an https address, and point a tunnel or an ingress for it at the Service
`front-door-connector`. Put no login in front of it that the apps couldn't get past. The one they can is
Cloudflare Access with Managed OAuth, and the connector has to know of it ([below](#with-cloudflare-access)).

**Adding it to an app.** Make a key for each app (`wstack door keys add "claude app"`): the agents see its
name, and revoking it signs that app out. Then add a custom connector with the address
`<publicUrl>/mcp` in the app's settings on the web, call it `wstack`, and paste the key on the page that
opens. ChatGPT only lets some plans and workspaces add one. On other devices it is there once it is added.

The name matters in Claude, because an agent signed in to the same Claude account gets that account's
connectors too. With this one it could write to the others as you, and mark your answers as read. So
wstack takes the connector named `wstack` out of an agent's session ([claude.ts](../desk/claude.ts)). It
stays in a `claude` that an agent starts itself. What comes through it is still a `cli`'s, never an approval.

**Signing in** ([oauth.ts](oauth.ts)) is OAuth, with the door as its own small server. The app registers
itself and sends you to the page, and the key you paste there gets it tokens: one for an hour at a time,
and one to renew it, which changes at every use and ends after 90 days without one. Only Claude,
ChatGPT and apps on your own computer can be sent back to with a code. A client that can send a header needs none
of that: a front door key works as its `Bearer` token.

### With Cloudflare Access

In place of a key, a person can sign in to the connector through [Cloudflare
Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
With its Managed OAuth, Access is the OAuth server: nobody it doesn't let in reaches the connector at
all, and there is no key to make or paste.

1. Make a self-hosted Access application for the connector's address, with a policy that allows the
   emails that may come in, and turn on Managed OAuth. Allow the apps' redirect URIs there
   (`https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback` for Claude),
   or they can't register. The grant's session is how long an app stays signed in.
2. Give the chart `frontDoor.connector.access`: your team's domain (`team`) and the application's AUD tag
   (`audience`).

The connector then checks the token Access signs for every request ([access.ts](access.ts)), and takes
nothing else: no front door key, and none of its own sign-in. The agents see a person's email as the
caller's name. A service token gets in nowhere, since it names no person. Access's policy alone says who
gets in, so taking someone out of it is how they are kept out.

The keys Access signs with come from your team's domain, through the office's egress proxy, which lets
that host through for it. The proxy has one list for everyone who uses it, so the door could then reach
the model services' hosts too.

## For a person's computer

The same door lets in a person's own computer, where the office's agents may run commands by its
owner's rules: its [daemon](../daemon/README.md) asks here for work. A computer's key is of another
kind, `wck_` and 40 letters or digits. It opens `/v1/computer/...` and nothing else, and a caller's
key doesn't open that.

| Call | What |
| --- | --- |
| `GET /v1/computer/me` | `{ name }`: which computer this is |
| `POST /v1/computer/hello` `{ version, projects, paused?, started? }` | it is here, with these projects |
| `GET /v1/computer/work?timeout=<s>` | `{ jobs, stop }`: commands to run, and running ones to end; waits up to 50 s |
| `POST /v1/computer/jobs/<id>` `{ status, output?, at?, exit?, why? }` | what became of one |

## Keys and limits

A key is `sbk_` and 40 letters or digits, and only its SHA-256 is kept. Its name is who the caller
is: the agent sees "a line with <name>". Keys come from three places:

- `wstack door keys add <name>` (and `list`, `revoke <name>`), which runs in the door's pod
  through kubectl exec: whoever can exec there is an admin. The key is printed once.
- `frontDoor.keys` in the chart's values: `{ "laptop claude": "<the key's SHA-256>" }`. Make a key
  yourself, and give the chart only its hash:

  ```sh
  key="sbk_$(head -c 20 /dev/urandom | od -An -tx1 | tr -d ' \n')"; echo "$key"; printf %s "$key" | sha256sum
  ```
- a keys file the host hands in, the Secret named by `frontDoor.keysSecret` with `keys.json`:
  `[{ "name": "laptop claude", "key": "sbk_..." }]`, or `"hash"` (the key's SHA-256) instead of
  `"key"`. Keep it in sops.

A computer's key comes from the same places: `wstack door keys add <computer> --computer` (and
`revoke <computer> --computer`), `frontDoor.computers` in the values, or the keys file, where an
entry with a `hash` also needs `"kind": "computer"`.

A key from the values or the file goes only by taking it out there. The door reads both again when
they change, without a restart; Kubernetes takes a minute or two to hand it the change.

There is no admin key: the door's API is for callers only. Each key gets 120 requests a minute and
60 messages an hour; a message is at most 16,000 characters. A computer's gets 1,200 requests a
minute, for the output of what runs there.

## Running it

The Helm chart runs it with `frontDoor.enabled` (it needs the post office). `frontDoor.from` serves
its port on every node's address to those ranges only (a VPN, say), and `publicUrl` is where callers
reach it. Standalone:

```sh
WSTACK_FRONT_DOOR=door.json WSTACK_POST_OFFICE=http://manager:8765 WSTACK_PROGRAM_TOKEN=... \
  bun parts/front-door/frontdoor.ts
```

with `door.json` as `{ "db": "keys.sqlite", "publicUrl": "...", "port": 8780, "keysFile": "...", "client": "dist/wstack.mjs" }`,
and `"connector": { "port": 8781, "publicUrl": "https://..." }` for the connector.

```sh
bun test parts/front-door parts/cli parts/post-office/lines.test.ts
```
