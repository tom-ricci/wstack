{
  description = "cloud-agent: switchboard (a Discord harness for teams of Claude Code agents) and its images";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      # x86_64-linux only for now: switchboard's npm dependencies include a platform-specific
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
        switchboard = pkgs.callPackage ./nix/switchboard.nix { };
        images = pkgs.callPackage ./nix/images.nix { inherit switchboard; };
      };
    in
    {
      packages = forSystems (
        pkgs:
        let
          b = build pkgs;
        in
        {
          inherit (b) switchboard;
          # each is a script that streams the image as a tarball: `$(nix build --print-out-paths
          # .#agent-image) | docker load`, or straight to a registry with skopeo
          agent-image = b.images.agent;
          manager-image = b.images.manager;
          router-image = b.images.router;
          convert-image = b.images.convert;
          program-image = b.images.program;
          default = b.switchboard;
        }
      );

      # an agent image with more tools on its PATH:
      #   cloud-agent.lib.x86_64-linux.mkAgentImage { extraPackages = [ pkgs.ripgrep ]; }
      lib = forSystems (pkgs: { inherit ((build pkgs).images) mkAgentImage; });

      checks = forSystems (pkgs: {
        inherit ((build pkgs)) switchboard;
      });
    };
}
