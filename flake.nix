{
  description = "wstack, the agentic office: a team of Claude Code agents on Discord, and its images";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      # x86_64-linux only for now: wstack's npm dependencies include a platform-specific
      # package (the Agent SDK's native Claude Code), so each system needs its own depsHash
      systems = [ "x86_64-linux" ];
      forSystems = f: nixpkgs.lib.genAttrs systems (system: f (pkgsFor system));

      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          # Claude Code is unfree; nothing else is let through
          config.allowUnfreePredicate = pkg: nixpkgs.lib.getName pkg == "claude-code";
        };

      build = pkgs: rec {
        wstack = pkgs.callPackage ./nix/wstack.nix { };
        codex = pkgs.callPackage ./nix/codex.nix { };
        # Claude Code from nixpkgs' own package, at the release in nix/claude-code.json (its
        # manifest.zst.json: https://downloads.claude.ai/claude-code-releases/<version>/manifest.zst.json).
        # nixpkgs lags behind the releases a new model needs; to bump, fetch the new manifest
        claude-code = pkgs.claude-code.override { manifest = pkgs.lib.importJSON ./nix/claude-code.json; };
        images = pkgs.callPackage ./nix/images.nix { inherit wstack codex claude-code; };
      };
    in
    {
      packages = forSystems (
        pkgs:
        let
          b = build pkgs;
        in
        {
          inherit (b) wstack codex claude-code;
          # each is a script that streams the image as a tarball: `$(nix build --print-out-paths
          # .#agent-image) | docker load`, or straight to a registry with skopeo
          agent-image = b.images.agent;
          manager-image = b.images.manager;
          router-image = b.images.router;
          convert-image = b.images.convert;
          program-image = b.images.program;
          proxy-image = b.images.proxy;
          backup-image = b.images.backup;
          desktop-image = b.images.desktop;
          default = b.wstack;
        }
      );

      # an agent image with more tools on its PATH:
      #   wstack.lib.x86_64-linux.mkAgentImage { extraPackages = [ pkgs.ripgrep ]; }
      lib = forSystems (pkgs: { inherit ((build pkgs).images) mkAgentImage; });

      # nix develop: what working on wstack needs, at the versions CI uses
      devShells = forSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.bun
            pkgs.nodejs
            pkgs.kubernetes-helm
            pkgs.kubectl
            # a throwaway k3s cluster in Docker, to try the chart on
            pkgs.k3d
            pkgs.skopeo
          ];
        };
      });

      checks = forSystems (pkgs: {
        inherit ((build pkgs)) wstack;
      });
    };
}
