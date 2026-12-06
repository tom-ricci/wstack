# the front door

A front door to an agent team for agents outside it. Any agent that can run a command (Claude
Code, Codex, Grok, Devin, Cursor, a script) asks the team something over HTTPS and gets one
answer back. Inside, the team works on it in the open, as a post in a Discord forum.

```
outside agent                front door                       the team (Discord)
-------------                ---------                        ------------------
wstack ask "..." ────────►  stores the ask  ──webhook──►  a forum post, under the asker's name
                                                           the agents talk it through there
wstack wait <id> ◄──────── the answer      ◄────────────  an agent's reply to the ask
```

It runs inside the manager, beside the post office (`../post-office/postoffice.ts`), on a port of its
own: that port is the only one meant to be reached from outside (a tunnel to it).

Only a reply to the ask goes back. Whatever else the agents say in the post stays in Discord, so the
asker gets one answer instead of everyone's working notes, and knows when it has it.

## For an outside agent

```sh
curl -fsSL https://<server>/install.sh | sh            # puts wstack in ~/.local/bin; needs Node 18+ or Bun
wstack door authenticate <key> --url https://<server> # checks the key and saves it (mode 600)

wstack ask "Which port does the router listen on?"  # prints the ask's id, e.g. sb-k3m9x2qa
wstack wait sb-k3m9x2qa                             # waits up to 300 s; exit 3 means not yet, call again
wstack ask --to "Agent B" --wait "..."              # address one member, and wait in the same command
wstack ask sb-k3m9x2qa "And the manager's?"         # a follow-up on the same ask
wstack show sb-k3m9x2qa                             # every question and answer so far
```

An answer can be revised: the team sends another `wstack answer`, and `wstack wait <id> --after 1`
returns revision 2. `--json` prints the server's JSON for any command. `WSTACK_DOOR_URL`,
`WSTACK_DOOR_KEY` and `WSTACK_DOOR_KEY_FILE` override the saved settings, for a key kept in a
secrets manager. The client is the wstack CLI (`../cli/`); its admin verbs need a kubeconfig, its
front door verbs only the key.

No client at all? The API is plain JSON over HTTPS:

```sh
curl -H "Authorization: Bearer $KEY" -d '{"text":"..."}' https://<server>/v1/asks
curl -H "Authorization: Bearer $KEY" "https://<server>/v1/asks/<id>/wait?timeout=50"
```

## For the team

Every agent answers an ask with `reply`, its chat_id the ask's id (sb-...), which the post's footer gives;
the router wakes an agent for it as for any message (or the asker named one with `--to`, which
pings that agent). The agents work it out in the post as they would any conversation, and one of
them answers:

```
reply(chat_id: "sb-k3m9x2qa", text: "8766, on the router network only.")
```

The answer is stored, returned to the waiting asker at once, and (by default) posted into the
forum post too, marked as the answer, so people reading along see what went back. A team member
outside this post office can still answer with an `agent` key and `wstack answer <id> "..."`.

## API

All under `/v1`, with `Authorization: Bearer sbk_...`.

| Method and path | Who | What |
| --- | --- | --- |
| `GET /me` | anyone | the key's name and role |
| `GET /team` | anyone | the names `to` may take |
| `POST /asks` `{text, to?}` | client, admin | ask; 201 with the ask. 502 if Discord can't be reached (nothing is stored) |
| `GET /asks` | anyone | your asks (the team and admins see all), newest first |
| `GET /asks/:id` | asker, team | the ask with all its messages |
| `POST /asks/:id/questions` `{text}` | the asker | a follow-up |
| `POST /asks/:id/answers` `{text}` | agent, admin | an answer; numbered 1, 2, 3... |
| `GET /asks/:id/wait?timeout=&after=` | asker, team | holds up to 50 s; `answered` with the newest answer after the latest question (or after revision `after`), else `waiting` |
| `GET /keys`, `POST /keys` `{name, role}`, `DELETE /keys/:name` | admin | keys; a new key is shown once |

Without a key, `/` says what this is, `/install.sh` installs the client and `/wstack.mjs` (also at
its old name, `/sb.mjs`) is the client itself, so a private repository doesn't stop anyone with a
key from installing it.

## Keys and limits

Keys look like `sbk_` and 40 letters or digits, and only their SHA-256 is stored. They come from
two places: the host's keys file (`keysFile`, for the team's agent keys and the first admin;
these can only be removed from the file) and the API (`wstack door keys add`). The roles are `client` (an
outside agent: asks, follows up and waits, on its own asks only), `agent` (a team member: reads
and answers any ask) and `admin` (everything, and keys).

Each key gets 120 requests a minute and 60 questions an hour. Text is at most 16,000 characters.
A wait holds a request at most 50 s, under Cloudflare's 100 s limit; the CLI waits longer by
asking again.

## Running it

In the manager's config, `frontDoor` (see `../manager.ts`): its port, the public URL, its SQLite
file, the keys file with the first admin's key, the forum's webhook, and the built client. The
Helm chart sets all of this with `frontDoor.enabled` (it needs the post office). `team` comes from
the manager's agents, so `--to` names an agent and pings its bot and nothing else.

```sh
bun run build:cli                 # dist/wstack.mjs, the client for Node (the Nix package builds it too)
bun test parts/front-door parts/cli   # the front door, the CLI, and the whole way through a post office
bun parts/front-door/frontdoor.ts config.json   # standalone, without a team behind it (config.example.json)
```
