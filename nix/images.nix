/**
  The images, built with dockerTools.streamLayeredImage: each package is a script that streams the
  image as a tarball (`$(nix build --print-out-paths .#agent-image) | docker load`).

  - agent: an agent, as the chart runs it (parts/desk/agent-entrypoint.sh), as the user claude
    (uid and gid 1500) with its home in /home/claude. Claude Code, Codex with its system config
    (/etc/codex/config.toml, from parts/desk/codex/config.toml), wstack at /opt/wstack, and the
    tools an agent reaches for: the guarded git (parts/desk/git), gh, the skills cli with the
    find-skills skill, docker's client, python. It carries Nix and its database, owned by the
    agent, so it can still `nix shell` whatever it lacks. mkAgentImage { extraPackages } bakes in
    more.
  - manager: the manager (parts/post-office/manager.ts), with bun and nothing an agent needs. It holds every bot
    token, so it carries no git, ssh, nix or model login.
  - router: the router service (parts/router/decide.ts), with Claude Code for its `claude -p` calls.
  - convert: the converter (parts/converter/convert.ts), with whisper.cpp and its speech model, MarkItDown,
    ffmpeg and poppler, for the previews of the files people send.
  - program: a program (programs/), with bun and wstack and nothing else.
  - desktop: an agent's desktop (parts/desktop), beside it in its pod, as the same user: sway with
    no screen, Chromium and screen-relay. The agent's image has the tools that drive it.
  - proxy: the egress proxy (chart/templates/egress.yaml): tinyproxy, and nothing else; its config
    comes from the chart.
  - backup: the backup program (programs/backup), with restic and ssh (for sftp repositories).

  The services run as root, as the old Dockerfile did: the chart drops every capability and
  forbids privilege escalation.
  Configuration is never in an image; it comes from the chart's values.
*/
{
  lib,
  dockerTools,
  writeShellScript,
  wstack,
  claude-code,
  codex,
  bun,
  bash,
  runCommand,
  symlinkJoin,
  replaceVars,
  writeShellScriptBin,
  gh,
  docker-client,
  which,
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
  util-linuxMinimal,
  less,
  jq,
  ripgrep,
  nix,
  fetchurl,
  whisper-cpp,
  python3,
  ffmpeg-headless,
  poppler-utils,
  tinyproxy,
  restic,
  callPackage,
  makeFontsConf,
  sway,
  xwayland,
  waybar,
  foot,
  chromium,
  dbus,
  at-spi2-core,
  noto-fonts,
  noto-fonts-cjk-sans,
  noto-fonts-color-emoji,
  dejavu_fonts,
  liberation_ttf,
  agent-browser,
}:
let
  home = "/home/agent";

  # wstack where the chart and the entrypoint look for it, and the entrypoint on the PATH
  layout = ''
    mkdir -p opt usr/local/bin tmp .${home}
    chmod 1777 tmp
    ln -s ${wstack}/lib/wstack opt/wstack
    ln -s ${wstack}/lib/wstack/parts/desk/agent-entrypoint.sh usr/local/bin/agent-entrypoint
  '';

  # nix as root in a container: no build users to hand builds to, and no sandbox (it needs
  # namespaces the chart's pods don't get)
  # the agent's user. Claude Code keeps an agent's memory by its folder (~/desk), so neither the
  # user nor the home ever changes
  agentUser = {
    name = "claude";
    uid = "1500";
    home = "/home/claude";
  };

  # git that won't rewrite or delete a default branch, and keeps a commit's message the agent's
  # own, without Claude Code's attribution (parts/desk/git)
  hooks = runCommand "wstack-git-hooks" { } ''
    install -D -m 0755 ${../parts/desk/git/pre-push.sh} $out/pre-push
    install -D -m 0755 ${../parts/desk/git/prepare-commit-msg.sh} $out/prepare-commit-msg
    patchShebangs $out
  '';
  guardedGit = symlinkJoin {
    name = "git-guarded";
    paths = [ git ];
    postBuild = ''
      rm $out/bin/git
      install -m 0755 ${
        replaceVars ../parts/desk/git/git.sh {
          bash = "${bash}/bin/bash";
          git = "${git}/bin/git";
          inherit hooks;
        }
      } $out/bin/git
    '';
  };

  # the skills cli (skills.sh), which finds and installs agent skills: an npm package, run through
  # npx at a fixed version
  skillsCli = writeShellScriptBin "skills" ''
    exec ${nodejs}/bin/npx --yes skills@1.9.0 "$@"
  '';

  # the find-skills skill, which teaches an agent to look for a skill when it lacks one, pinned to
  # a commit of vercel-labs/skills. The entrypoint puts it in the agent's skills every start
  findSkills = fetchurl {
    url = "https://raw.githubusercontent.com/vercel-labs/skills/57217cf86ba38148a57af9e90d14a4c049558330/skills/find-skills/SKILL.md";
    sha256 = "0vwp2kmlfrhszqs33wb5dmrinni08a2hmfl4km5gwx1yw6hfw3n0";
  };

  # what an agent with a desktop drives it with (parts/desktop), on every agent's PATH: small, and an
  # agent without one isn't told about them
  screenRelay = callPackage ./screen-relay.nix { };
  agentDesktop = callPackage ./agent-desktop.nix { };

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
      name ? "wstack-agent",
      tag ? "latest",
      extraPackages ? [ ],
    }:
    dockerTools.streamLayeredImage {
      inherit name tag;
      contents = [
        dockerTools.binSh
        dockerTools.usrBinEnv
        dockerTools.caCertificates
        (dockerTools.fakeNss.override {
          extraPasswdLines = [
            "${agentUser.name}:x:${agentUser.uid}:${agentUser.uid}::${agentUser.home}:/bin/bash"
          ];
          extraGroupLines = [ "${agentUser.name}:x:${agentUser.uid}:" ];
        })
        wstack
        claude-code
        codex
        bun
        # node and npm (npx): the entrypoint edits Claude Code's settings with it, and the skills
        # cli runs on it
        nodejs
        skillsCli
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
        which
        curl
        guardedGit
        gh
        openssh
        # talks to a docker daemon, when the agent is given one
        docker-client
        python3
        # for the agent's own long-running work
        tmux
        procps
        # setsid, flock and the like, to detach and guard background jobs
        util-linuxMinimal
        less
        jq
        ripgrep
        nix
        agent-browser
        agentDesktop
        screenRelay
      ] ++ extraPackages;
      # nix in the container has to know what its store already holds, and be allowed to add to it
      includeNixDB = true;
      extraCommands =
        layout
        + nixConf
        + ''
          mkdir -p .${agentUser.home} etc/wstack/skills/find-skills etc/codex
          cp ${findSkills} etc/wstack/skills/find-skills/SKILL.md
          cp ${../parts/desk/codex/config.toml} etc/codex/config.toml
        '';
      fakeRootCommands = ''
        chown ${agentUser.uid}:${agentUser.uid} nix nix/store .${agentUser.home}
        chown -R ${agentUser.uid}:${agentUser.uid} nix/var
      '';
      config = {
        Entrypoint = [ "/usr/local/bin/agent-entrypoint" ];
        User = "${agentUser.uid}:${agentUser.uid}";
        Env = [
          "HOME=${agentUser.home}"
          "USER=${agentUser.name}"
          "SHELL=/bin/bash"
          "PATH=/usr/local/bin:/bin:/usr/bin"
          "LANG=C.UTF-8"
          "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
          "NIX_SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
        ];
        # its conversation, memory, message record and files live here
        Volumes.${agentUser.home} = { };
        WorkingDir = agentUser.home;
      };
    };

  # an image for one of wstack's services: bun, wstack, and what the service needs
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
    name = "wstack-manager";
    packages = [ coreutils ];
    cmd = "/opt/wstack/parts/post-office/manager.ts";
  };

  router = service {
    name = "wstack-router";
    packages = [ claude-code ];
    cmd = "/opt/wstack/parts/router/decide.ts";
  };

  convert = service {
    name = "wstack-convert";
    packages = [
      whisper
      markitdown
      ffmpeg-headless
      poppler-utils
    ];
    cmd = "/opt/wstack/parts/converter/convert.ts";
    # where the chart's convert.json looks for the model
    extraCommands = ''
      mkdir -p opt/whisper
      ln -s ${whisperModel} opt/whisper/model.bin
    '';
  };

  program = service { name = "wstack-program"; };

  # the model services' one way out: no shell, no bun, only tinyproxy (the chart runs it as nobody)
  proxy = dockerTools.streamLayeredImage {
    name = "wstack-proxy";
    tag = "latest";
    contents = [
      dockerTools.fakeNss
      tinyproxy
    ];
    config.Cmd = [
      "/bin/tinyproxy"
      "-d"
      "-c"
      "/config/tinyproxy.conf"
    ];
  };

  # the backup program, as `wstack-backup` on the PATH (kubectl exec deploy/backup -- wstack-backup ...)
  backupCommand = writeShellScript "wstack-backup" ''
    exec ${bun}/bin/bun /opt/wstack/programs/backup/backup.ts "$@"
  '';
  backup = service {
    name = "wstack-backup";
    cmd = "/opt/wstack/programs/backup/backup.ts";
    packages = [
      restic
      openssh
    ];
    extraCommands = ''
      ln -s ${backupCommand} usr/local/bin/wstack-backup
    '';
  };

  # an agent's desktop. Fonts for what a browser meets: the web's usual ones, Chinese, Japanese and
  # Korean, and emoji; without them pages are boxes
  desktopFonts = makeFontsConf {
    fontDirectories = [
      noto-fonts
      noto-fonts-cjk-sans
      noto-fonts-color-emoji
      dejavu_fonts
      liberation_ttf
    ];
    includes = [ "${../parts/desktop/fonts.conf}" ];
  };
  desktop = dockerTools.streamLayeredImage {
    name = "wstack-desktop";
    tag = "latest";
    contents = [
      dockerTools.binSh
      dockerTools.usrBinEnv
      dockerTools.caCertificates
      (dockerTools.fakeNss.override {
        extraPasswdLines = [
          "${agentUser.name}:x:${agentUser.uid}:${agentUser.uid}::${agentUser.home}:/bin/bash"
        ];
        extraGroupLines = [ "${agentUser.name}:x:${agentUser.uid}:" ];
      })
      bashInteractive
      coreutils
      util-linuxMinimal
      procps
      dbus
      sway
      xwayland
      waybar
      foot
      chromium
      screenRelay
    ];
    extraCommands = ''
      mkdir -p etc/wstack/desktop etc/chromium/policies/managed tmp .${agentUser.home}
      chmod 1777 tmp
      cp ${../parts/desktop}/{desktop.sh,dbus.conf,sway.conf,waybar.jsonc,waybar.css} etc/wstack/desktop/
      cp ${../parts/desktop/chromium-policy.json} etc/chromium/policies/managed/wstack.json
    '';
    fakeRootCommands = ''
      chown ${agentUser.uid}:${agentUser.uid} .${agentUser.home}
    '';
    config = {
      Entrypoint = [ "/etc/wstack/desktop/desktop.sh" ];
      User = "${agentUser.uid}:${agentUser.uid}";
      Env = [
        "HOME=${agentUser.home}"
        "USER=${agentUser.name}"
        "SHELL=/bin/bash"
        "PATH=/bin:/usr/bin"
        "LANG=C.UTF-8"
        "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
        "FONTCONFIG_FILE=${desktopFonts}"
        "AT_SPI=${at-spi2-core}"
      ];
      WorkingDir = agentUser.home;
    };
  };
in
{
  inherit
    mkAgentImage
    desktop
    manager
    router
    convert
    program
    proxy
    backup
    ;
  agent = mkAgentImage { };
}
