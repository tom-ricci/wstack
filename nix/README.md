# Images

Built with Nix (`dockerTools.streamLayeredImage`), one per component. Each package is a script
that streams the image as a tarball:

```sh
$(nix build --print-out-paths .#agent-image) | docker load      # wstack-agent:latest
$(nix build --print-out-paths .#manager-image) | docker load    # wstack-manager:latest
```

- **agent**: an agent as the chart runs it (`parts/desk/agent-entrypoint.sh`), as the user
  `claude` (uid and gid 1500, home `/home/claude`, working in `~/desk`). Claude Code, wstack at
  `/opt/wstack`, and the tools an agent reaches for: git (guarded, see `parts/desk/git`), gh,
  the `skills` cli with the find-skills skill, docker's client, python, curl, jq, ripgrep,
  tmux, node, bun, what drives a desktop (agent-browser, agent-desktop, screen-relay)... It carries Nix and its database, owned by the agent, so it can still
  `nix shell` whatever it lacks.
- **desktop**: an agent's desktop ([parts/desktop](../parts/desktop/)): sway, Chromium,
  screen-relay and fonts, as the same user. About 2.7 GB in docker.
- **manager**: the post office and the office bot (`parts/post-office/manager.ts`), with nothing
  an agent needs and no model login.
- **router**: the router service (`parts/router/decide.ts`) and Claude Code; airlock's intake runs
  on it too.
- **convert**: the converter (`parts/converter/convert.ts`) with whisper.cpp and its model,
  MarkItDown (its document readers only), ffmpeg and poppler.
- **program**: the programs (idle nudge, schedule, airlock): wstack and bun.
- **backup**: the backup program (`programs/backup`), with restic and ssh, and
  `wstack-backup` on the PATH.
- **proxy**: tinyproxy alone, for the egress proxy.

The chart runs `ghcr.io/tom-ricci/wstack-<image>:<its version>` unless told otherwise: images
loaded by hand, as above, are `wstack-<image>:latest`, which the values pick with
`images: { registry: "", tag: latest }`. A release (`v*` tag) publishes them all with its version
([.github/workflows/release.yml](../.github/workflows/release.yml)).

More tools baked into the agent image:

```nix
wstack.lib.x86_64-linux.mkAgentImage { extraPackages = [ pkgs.ffmpeg ]; }
```

Configuration is never in an image; it comes from the chart's values. The agent runs as
`claude`; the services run as root, and the chart drops every capability and forbids privilege
escalation for them, except (for now) the manager's own container: see
[docs/security.md](../docs/security.md).

wstack's npm dependencies are a fixed-output derivation of `bun.lock`
(`nix/wstack.nix`): when bun.lock changes, `depsHash` changes with it. Build once with
`lib.fakeHash` and take the hash nix prints. Only x86_64-linux for now, because the Agent SDK's
native package differs per platform, so each system needs its own hash.
