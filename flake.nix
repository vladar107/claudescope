{
  description = "Local, read-only viewer for AI coding-agent transcripts";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs { inherit system; };
        inherit (pkgs) lib;
        node = pkgs.nodejs_22;

        # The musl binding breaks autoPatchelf on glibc.
        duckdbBinding =
          if pkgs.stdenv.isDarwin then
            (if pkgs.stdenv.isAarch64 then "darwin-arm64" else "darwin-x64")
          else
            (if pkgs.stdenv.isAarch64 then "linux-arm64" else "linux-x64");

        # Ignore release versions so only dependency changes invalidate npmDepsHash.
        depsLock = pkgs.runCommand "claudescope-deps-lock" { nativeBuildInputs = [ pkgs.jq ]; } ''
          mkdir -p $out
          jq '.version = "0.0.0" | .packages[""].version = "0.0.0"' \
            ${self}/package-lock.json > $out/package-lock.json
          jq '.version = "0.0.0"' ${self}/package.json > $out/package.json
        '';

        claudescope = pkgs.buildNpmPackage {
          pname = "claudescope";
          version = (builtins.fromJSON (builtins.readFile ./package.json)).version;

          src = self;

          npmDeps = pkgs.fetchNpmDeps {
            src = depsLock;
            hash = "sha256-aaDBvNqbax9NsiZ7+CMhzawDmwtsEchuAIu5cbUXuhA=";
          };

          nodejs = node;

          npmBuildScript = "bundle";

          # npmConfigHook checks the lockfile against the one used for depsLock.
          postPatch = ''
            ${pkgs.jq}/bin/jq '.version = "0.0.0" | .packages[""].version = "0.0.0"' \
              package-lock.json > package-lock.json.tmp
            mv package-lock.json.tmp package-lock.json
          '';

          dontNpmInstall = true;

          nativeBuildInputs =
            [ pkgs.makeWrapper ]
            ++ lib.optionals pkgs.stdenv.isLinux [ pkgs.autoPatchelfHook ];
          buildInputs = lib.optionals pkgs.stdenv.isLinux [ pkgs.stdenv.cc.cc.lib ];

          installPhase = ''
            runHook preInstall

            mkdir -p $out/lib/claudescope
            cp -R dist/. $out/lib/claudescope/

            mkdir -p $out/lib/claudescope/node_modules/@duckdb
            cp -R node_modules/@duckdb/node-api $out/lib/claudescope/node_modules/@duckdb/
            cp -R node_modules/@duckdb/node-bindings $out/lib/claudescope/node_modules/@duckdb/
            cp -R node_modules/@duckdb/node-bindings-${duckdbBinding} $out/lib/claudescope/node_modules/@duckdb/

            # The logs command needs tail on PATH.
            makeWrapper ${node}/bin/node $out/bin/claudescope \
              --add-flags $out/lib/claudescope/cli.js \
              --prefix PATH : ${lib.makeBinPath [ pkgs.coreutils ]}

            runHook postInstall
          '';

          meta = {
            description = "Local, read-only viewer for AI coding-agent transcripts";
            homepage = "https://github.com/vladar107/claudescope";
            license = lib.licenses.mit;
            mainProgram = "claudescope";
            platforms = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
          };
        };
      in
      {
        packages.default = claudescope;
        packages.claudescope = claudescope;

        apps.default = {
          type = "app";
          program = "${claudescope}/bin/claudescope";
        };

        checks.default = pkgs.runCommand "claudescope-version" { } ''
          ${claudescope}/bin/claudescope version > "$out"
        '';
      }
    );
}
