{
  description = "Effect-native agents with durable Threads, as the agent, agent-storage-sql, agent-storage-sqlite, agent-storage-postgres, agent-storage-memory, agent-storage-cloudflare, agent-platform-node, agent-platform-cloudflare, agent-pr-review, agent-testing and agent-ai-decision packages.";

  nixConfig = {
    extra-substituters = "https://nix.systemfsoftware.com";
    extra-trusted-public-keys = "nix-cache-1:wXA8I4DayNW9q6enUyQA/P/nT38pGSTLt374t3gsn7M=";
  };

  inputs = {
    core.url = "github:systemfsoftware/systemfsoftware/28c192fc592cf72cc9d4297fcd5e6540a50d52f9";
    nixpkgs.follows = "core/nixpkgs";
    pnpm-release-management.url = "github:systemfsoftware/pnpm-release-management/3da32f4fa6f01af0a9a0cdab5cc8eb5d134b2de3";
    gritlint.url = "github:systemfsoftware/gritlint/699ab681c48c9e001fb3ee3527ad277080430ee2";
  };

  outputs = { self, core, nixpkgs, pnpm-release-management, gritlint, ... }:
    let
      lib = nixpkgs.lib;
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forEachSystem = fn: lib.genAttrs systems (system: fn nixpkgs.legacyPackages.${system});

      workspaceOf = pkgs:
        pnpm-release-management.lib.mkPnpmWorkspacePackages {
          inherit pkgs;
          src = self;
          pname = "agent";
          pnpm = pkgs.pnpm_12;
        };

      dprintOf = pkgs:
        core.lib.mkDprint {
          inherit pkgs;
          config = ./dprint.json;
        };
    in
    {
      packages = forEachSystem (pkgs: (workspaceOf pkgs) // {
        dprint = dprintOf pkgs;
        gritlint = gritlint.packages.${pkgs.stdenv.hostPlatform.system}.gritlint;
      });

      checks = forEachSystem (pkgs: {
        consumer-store = pnpm-release-management.lib.mkPnpmConsumerStore {
          inherit pkgs;
          src = self;
          pname = "agent";
          pnpm = pkgs.pnpm_12;
        };
      });

      devShells = forEachSystem (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_26
            pkgs.pnpm_12
            (dprintOf pkgs)
          ];
        };
      });
    };
}
