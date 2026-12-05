/**
  The images, built with dockerTools.streamLayeredImage: each package is a script that streams the
  image as a tarball (`$(nix build --print-out-paths .#agent-image) | docker load`).

  - agent: an agent, as the chart runs it (deploy/agent-entrypoint.sh). Claude Code, switchboard
    at /opt/switchboard, and the tools an agent reaches for. It carries Nix and its database, so an
    agent can still `nix shell` whatever it lacks. mkAgentImage { extraPackages } bakes in more.
  - manager: the manager (src/manager.ts), with bun and nothing an agent needs. It holds every bot
    token, so it carries no git, ssh, nix or model login.
  - router: the router service (src/decide.ts), with Claude Code for its `claude -p` calls.
  - convert: the converter (src/convert.ts), with whisper.cpp and its speech model, MarkItDown,
    ffmpeg and poppler, for the previews of the files people send.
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
  fetchurl,
  whisper-cpp,
  python3,
  ffmpeg-headless,
  poppler-utils,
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

  # an image for one of switchboard's services: bun, switchboard, and what the service needs
  service =
    {
      name,
      packages ? [ ],
      cmd ? null,
      extraCommands ? "",
    }:
    dockerTools.streamLayeredImage {
      inherit name;
      tag = "latest";
      contents = base ++ [ bun ] ++ packages;
      extraCommands = layout + extraCommands;
      config = {
        Env = env;
        WorkingDir = home;
      }
      // lib.optionalAttrs (cmd != null) {
        Cmd = [
          "bun"
          cmd
        ];
      };
    };

  # whisper.cpp without its examples' sdl and its own ffmpeg (the converter hands it wav), which
  # take its closure from 1.1 to 0.2 GiB
  whisper = whisper-cpp.override {
    withSDL = false;
    withFFmpegSupport = false;
  };

  # whisper.cpp's base.en, pinned to a revision of its repository. It does a voice memo in a few
  # seconds on a cpu
  whisperModel = fetchurl {
    url = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en.bin";
    hash = "sha256-oDd5yG3zMjB19eeWyyzlAp8A7Ihp7uP9+4l6/jbG0AI=";
  };

  # MarkItDown with the readers it is allowed and nothing else: not audio-transcription (it sends
  # audio to an online speech api), the azure ones or youtube
  markitdown = python3.withPackages (
    ps:
    [ ps.markitdown ]
    ++ (with ps.markitdown.optional-dependencies; pdf ++ docx ++ pptx ++ xlsx ++ outlook)
  );

  manager = service {
    name = "switchboard-manager";
    packages = [ coreutils ];
    cmd = "/opt/switchboard/src/manager.ts";
  };

  router = service {
    name = "switchboard-router";
    packages = [ claude-code ];
    cmd = "/opt/switchboard/src/decide.ts";
  };

  convert = service {
    name = "switchboard-convert";
    packages = [
      whisper
      markitdown
      ffmpeg-headless
      poppler-utils
    ];
    cmd = "/opt/switchboard/src/convert.ts";
    # where the chart's convert.json looks for the model
    extraCommands = ''
      mkdir -p opt/whisper
      ln -s ${whisperModel} opt/whisper/model.bin
    '';
  };

  program = service { name = "switchboard-program"; };
in
{
  inherit
    mkAgentImage
    manager
    router
    convert
    program
    ;
  agent = mkAgentImage { };
}
