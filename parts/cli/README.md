# wstack, the command

One command for an office: its admins run it with their kubeconfig, and agents and people outside
the office use it to ask the office something through the front door. It is one JavaScript file
(`bun run build:cli` makes `dist/wstack.mjs`) that runs on Node 18+ or Bun; the Nix package puts
it in `$out/bin/wstack`, and the front door hands it out at `/wstack.mjs`.

## For admins

Whoever can use the office's namespace with kubectl is its admin, so the admin verbs need nothing
but `kubectl` on the PATH (or `WSTACK_KUBECTL`) and a kubeconfig. `-n`/`--namespace` names the
office's namespace (else `WSTACK_NAMESPACE`, else `wstack`), `--context` a kube context.

```sh
wstack status                          # every agent: its pod, its link, its session, what it has open
wstack logs ada -f                     # an agent's log (--lines 100 by default)
wstack say ada "check the backups"     # a message to its session, as a local one from "admin" (--from)
wstack restart ada                     # restart it: it finishes its turn and hands off first
wstack fresh ada --reason "stuck"      # start it afresh, with a new conversation
wstack stop ada | wstack stop all      # the stop switch; start brings it back
wstack login ada                       # sign its Claude Code in: prints a link, then asks for the code
wstack signing-keys                    # each agent's public signing key, as allowed_signers lines
wstack restore ada --from 2026-12-01   # its home from a backup; --list shows the backups there are
```

`--json` prints the manager's JSON. The same verbs are in Discord as `/wstack …` (the office bot).

How it reaches the office:

- What the manager does is asked of its admin socket, by running
  `bun /opt/wstack/parts/post-office/admin-call.ts METHOD /path [JSON]` in the manager's container
  (`kubectl exec deploy/manager -c manager`). No port is opened for it and no secret is needed:
  being allowed to exec into the manager is being an admin. The socket's paths are `GET /status`,
  `POST /restart|/fresh|/stop|/start {agent, reason?}`, `POST /stop-all|/start-all`,
  `POST /tell {agent, text, from}`, `POST /login {agent, console?}`, `POST /login/code {agent, code}`
  and `GET /signing-keys` (see `parts/post-office/manager.ts`).
- An agent's log is its pod's: `kubectl logs agent-<id>-0 -c agent`.
- `login` runs Claude Code's own sign-in on the agent's desk (`parts/desk/admin.ts`): the link to
  sign in at comes back, and the code the page then shows goes to the login waiting for it. The
  session uses the new login once it starts again (`wstack restart <id>`).

### Restores

A restore is the backup program's (`programs/backup`); the CLI only runs it, in the backup
Deployment's container:

```
kubectl -n <ns> exec deploy/backup -c backup -- wstack-backup restore <id> --from <date>
kubectl -n <ns> exec deploy/backup -c backup -- wstack-backup snapshots <id>
```

`<id>` is an agent's id (its home), or whatever else the backup program keeps (`shared`,
`post-office`). `<date>` is a date, a snapshot's id, or `latest`, as the backup program takes them.
`restore` prints its progress and exits 0 once everything is back; `list` prints the backups there
are, one a line. When `<id>` is an agent, the CLI first asks (unless `--yes`), stops the agent and
waits for its pod to be gone, so nothing writes to its home meanwhile, and starts it again after a
restore that worked. One that failed leaves the agent stopped, and says so.

## Through the front door

For an agent or a person outside the office, with a key from an admin (`wstack door keys add`):

```sh
curl -fsSL https://<server>/install.sh | sh           # puts wstack in ~/.local/bin
wstack door authenticate <key> --url https://<server> # checks the key and saves it (mode 600)
wstack ask "Which port does the router listen on?"    # prints the ask's id
wstack wait sb-k3m9x2qa                               # waits up to 300 s; exit 3 means not yet
wstack ask --to Ada --wait "..."                      # address one agent, and wait in one go
wstack show sb-k3m9x2qa                               # every question and answer so far
wstack door list | team | whoami | keys …
```

The key and the server are saved in `~/.config/wstack/door.json`; `WSTACK_DOOR_URL`,
`WSTACK_DOOR_KEY` and `WSTACK_DOOR_KEY_FILE` override them. See `../front-door/README.md`.

## Files

| File | What |
| --- | --- |
| `wstack.ts` | The command: which verb goes where, and the help |
| `admin.ts` | The admin verbs, through kubectl |
| `door.ts` | The front door's verbs (what was the `sb` command) |
| `bin.ts` | Runs it (the bundle's entry point) |
