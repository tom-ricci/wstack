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
        images = pkgs.callPackage ./nix/images.nix { inherit wstack; };
      };
    in
    {
      packages = forSystems (
        pkgs:
        let
          b = build pkgs;
        in
        {
          inherit (b) wstack;
          # each is a script that streams the image as a tarball: `$(nix build --print-out-paths
          # .#agent-image) | docker load`, or straight to a registry with skopeo
          agent-image = b.images.agent;
          manager-image = b.images.manager;
          router-image = b.images.router;
          convert-image = b.images.convert;
          program-image = b.images.program;
          default = b.wstack;
        }
      );

      # an agent image with more tools on its PATH:
      #   cloud-agent.lib.x86_64-linux.mkAgentImage { extraPackages = [ pkgs.ripgrep ]; }
      lib = forSystems (pkgs: { inherit ((build pkgs).images) mkAgentImage; });

      checks = forSystems (pkgs: {
        inherit ((build pkgs)) wstack;
      });
    };
}
