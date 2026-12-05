/**
  The images, built with dockerTools.streamLayeredImage: each package is a script that streams the
  image as a tarball (`$(nix build --print-out-paths .#agent-image) | docker load`).

  - agent: an agent, as the chart runs it (deploy/agent-entrypoint.sh). Claude Code, switchboard
    at /opt/switchboard, and the tools an agent reaches for. It carries Nix and its database, so an
    agent can still `nix shell` whatever it lacks. mkAgentImage { extraPackages } bakes in more.
  - manager: the manager (src/manager.ts), with Claude Code for the router's `claude -p` calls and
    nothing an agent needs. It holds every bot token, so it carries no git, ssh or nix.
  - program: a program (src/programs/), with bun and switchboard and nothing else.

  Both run as root, as the old Dockerfile did: the chart drops every capability and forbids privilege
  escalation, and IS_SANDBOX=1 is what lets Claude Code skip permission prompts as root there.
  Configuration is never in an image; it comes from the chart's values.
*/
{
  lib,
  dockerTools,
  writeShellScript,
  switchboard,
  claude-code,
  bun,
  nodejs,
  bashInteractive,
  coreutils,
  findutils,
  diffutils,
  gnugrep,
  gnused,
  gawk,
  gnutar,
  gzip,
  unzip,
  xz,
  curl,
  git,
  openssh,
  tmux,
  procps,
  less,
  jq,
  ripgrep,
  nix,
}:
let
  home = "/home/agent";

  # switchboard where the chart and the entrypoint look for it, and the entrypoint on the PATH
  layout = ''
    mkdir -p opt usr/local/bin tmp .${home}
    chmod 1777 tmp
    ln -s ${switchboard}/lib/switchboard opt/switchboard
    ln -s ${switchboard}/lib/switchboard/deploy/agent-entrypoint.sh usr/local/bin/agent-entrypoint
  '';

  # nix as root in a container: no build users to hand builds to, and no sandbox (it needs
  # namespaces the chart's pods don't get)
  nixConf = ''
    mkdir -p etc/nix
    cat > etc/nix/nix.conf <<'CONF'
    build-users-group =
    sandbox = false
    experimental-features = nix-command flakes
    CONF
  '';

  env = [
    "HOME=${home}"
    "USER=root"
    "SHELL=/bin/bash"
    "PATH=/usr/local/bin:/bin:/usr/bin"
    "LANG=C.UTF-8"
    "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
    "NIX_SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
  ];

  base = [
    dockerTools.binSh
    dockerTools.usrBinEnv
    dockerTools.caCertificates
    (dockerTools.fakeNss.override {
      extraPasswdLines = [ ];
    })
  ];

  mkAgentImage =
    {
      name ? "switchboard-agent",
      tag ? "latest",
      extraPackages ? [ ],
    }:
    dockerTools.streamLayeredImage {
      inherit name tag;
      contents = base ++ [
        switchboard
        claude-code
        bun
        # the entrypoint uses node to edit Claude Code's settings
        nodejs
        bashInteractive
        coreutils
        findutils
        diffutils
        gnugrep
        gnused
        gawk
        gnutar
        gzip
        unzip
        xz
        curl
        git
        openssh
        tmux
        procps
        less
        jq
        ripgrep
        nix
      ] ++ extraPackages;
      # nix in the container has to know what its store already holds
      includeNixDB = true;
      extraCommands = layout + nixConf;
      config = {
        Entrypoint = [ "/usr/local/bin/agent-entrypoint" ];
        Env = env;
        # its conversation, memory, message record and files live here
        Volumes.${home} = { };
        WorkingDir = home;
      };
    };

  manager = dockerTools.streamLayeredImage {
    name = "switchboard-manager";
    tag = "latest";
    contents = base ++ [
      bun
      claude-code
      bashInteractive
      coreutils
    ];
    extraCommands = layout;
    config = {
      Cmd = [
        "bun"
        "/opt/switchboard/src/manager.ts"
      ];
      Env = env;
      WorkingDir = home;
    };
  };

  program = dockerTools.streamLayeredImage {
    name = "switchboard-program";
    tag = "latest";
    contents = base ++ [ bun ];
    extraCommands = layout;
    config = {
      Env = env;
      WorkingDir = home;
    };
  };
in
{
  inherit mkAgentImage manager program;
  agent = mkAgentImage { };
}
