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
  tmux, node, bun... It carries Nix and its database, owned by the agent, so it can still
  `nix shell` whatever it lacks.
- **manager**: the manager, with Claude Code for the router's `claude -p` and nothing an agent
  needs.
- **backup**: the backup program (`programs/backup`), with restic and ssh, and
  `wstack-backup` on the PATH.

More tools baked into the agent image:

```nix
cloud-agent.lib.x86_64-linux.mkAgentImage { extraPackages = [ pkgs.ffmpeg ]; }
```

Configuration is never in an image; it comes from the chart's values. The agent runs as
`claude`; the services run as root, as the old Dockerfile's did, and the chart drops every
capability and forbids privilege escalation for all of them.

wstack's npm dependencies are a fixed-output derivation of `bun.lock`
(`nix/wstack.nix`): when bun.lock changes, `depsHash` changes with it. Build once with
`lib.fakeHash` and take the hash nix prints. Only x86_64-linux for now, because the Agent SDK's
native package differs per platform, so each system needs its own hash.
