# Images

Built with Nix (`dockerTools.streamLayeredImage`), one per component. Each package is a script
that streams the image as a tarball:

```sh
$(nix build --print-out-paths .#agent-image) | docker load      # switchboard-agent:latest
$(nix build --print-out-paths .#manager-image) | docker load    # switchboard-manager:latest
```

- **agent**: an agent as the chart runs it (`switchboard/deploy/agent-entrypoint.sh`): Claude
  Code, switchboard at `/opt/switchboard`, and the tools an agent reaches for (git, curl, jq,
  ripgrep, tmux, node, bun...). It carries Nix and its database, so an agent can still
  `nix shell` whatever it lacks.
- **manager**: the manager, with Claude Code for the router's `claude -p` and nothing an agent
  needs.

More tools baked into the agent image:

```nix
cloud-agent.lib.x86_64-linux.mkAgentImage { extraPackages = [ pkgs.ffmpeg ]; }
```

Configuration is never in an image; it comes from the chart's values. Both images run as root,
as the old Dockerfile's did: the chart drops every capability and forbids privilege escalation, and
`IS_SANDBOX=1` lets Claude Code skip permission prompts as root there.

switchboard's npm dependencies are a fixed-output derivation of `switchboard/bun.lock`
(`nix/switchboard.nix`): when bun.lock changes, `depsHash` changes with it. Build once with
`lib.fakeHash` and take the hash nix prints. Only x86_64-linux for now, because the Agent SDK's
native package differs per platform, so each system needs its own hash.
