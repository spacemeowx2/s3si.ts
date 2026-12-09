{
  description = "s3si.ts — Splatoon 3 battle exporter and MyGo desktop GUI";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (system: {
        s3si-gui = nixpkgs.legacyPackages.${system}.callPackage ./nix/s3si-gui.nix { };
        default = self.packages.${system}.s3si-gui;
      });

      overlays.default = final: _prev: {
        s3si-gui = final.callPackage ./nix/s3si-gui.nix { };
      };

      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt);
    };
}
