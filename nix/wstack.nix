/**
  wstack, packaged: the workspace's sources (parts/ and programs/) with node_modules beside them,
  at $out/lib/wstack, and wstack, wstack-desk, wstack-say, wstack-logs and idle-nudge in $out/bin.

  The npm dependencies are a fixed-output derivation of bun.lock: when bun.lock changes, depsHash
  has to change with it. Build once with lib.fakeHash and take the hash nix prints.
*/
{
  lib,
  stdenvNoCC,
  runCommand,
  bun,
  bash,
  cacert,
}:
let
  depsHash = "sha256-faxN/Zw7g1JWHkX3hQty1lW5Zq2nHC8FLHvmHIKCJes=";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bun.lock
      # bun reads its path aliases (@wstack/<part>/…) from here at run time
      ../tsconfig.json
      ../parts
      ../programs
      # the patch notes an agent is shown after an update (parts/desk/notices.ts)
      (lib.fileset.maybeMissing ../CHANGELOG.md)
    ];
  };

  # node_modules, as bun.lock pins it: production dependencies only, and no install scripts. It is
  # $out/node_modules, not $out itself: bun and node find a package's own dependencies by walking up
  # from its real path to a folder named node_modules, which a store path named
  # wstack-node-modules is not
  deps = stdenvNoCC.mkDerivation {
    name = "wstack-node-modules";
    src = runCommand "wstack-lock" { } ''
      mkdir $out
      cp ${src}/package.json ${src}/bun.lock $out/
    '';
    nativeBuildInputs = [
      bun
      cacert
    ];
    dontConfigure = true;
    buildPhase = ''
      export HOME=$TMPDIR
      bun install --frozen-lockfile --production --no-progress --ignore-scripts
    '';
    installPhase = ''
      mkdir $out
      cp -r node_modules $out/
    '';
    dontFixup = true;
    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = depsHash;
  };

  # a command in $out/bin that runs one of the workspace's files with bun
  tool = name: file: ''
    cat > $out/bin/${name} <<EOF
    #!${bash}/bin/bash
    exec ${bun}/bin/bun $out/lib/wstack/${file} "\$@"
    EOF
    chmod +x $out/bin/${name}
  '';
in
runCommand "wstack" { passthru = { inherit deps; }; } ''
  mkdir -p $out/lib $out/bin
  cp -r ${src} $out/lib/wstack
  chmod -R u+w $out/lib/wstack
  ln -s ${deps}/node_modules $out/lib/wstack/node_modules
  # every dependency loads, and its own dependencies with it, with bun's auto-install off: a module
  # bun can't find makes it fetch from npm, which in a pod hangs where the network is closed
  (cd $out/lib/wstack && HOME=$TMPDIR ${bun}/bin/bun --no-install -e '
    for (const name of ["discord.js", "@modelcontextprotocol/sdk/server/index.js", "@anthropic-ai/claude-agent-sdk", "@resvg/resvg-wasm"]) await import(name)
  ')
  # the wstack CLI (parts/cli), bundled into one file for Node: the front door hands it out at
  # /wstack.mjs, and $out/bin/wstack runs it. Its admin verbs need kubectl on the PATH
  mkdir -p $out/lib/wstack/dist
  HOME=$TMPDIR ${bun}/bin/bun build $out/lib/wstack/parts/cli/bin.ts --target=node --outfile=$out/lib/wstack/dist/wstack.mjs
  cat > $out/bin/wstack <<EOF
  #!${bash}/bin/bash
  exec ${bun}/bin/bun $out/lib/wstack/dist/wstack.mjs "\$@"
  EOF
  chmod +x $out/bin/wstack
  ${tool "wstack-desk" "parts/desk/host.ts"}
  ${tool "wstack-say" "parts/desk/say.ts"}
  ${tool "wstack-logs" "parts/desk/logs-query.ts"}
  ${tool "wstack-codex-tools" "parts/desk/codex/tools.ts"}
  ${tool "wstack-codex-hook" "parts/desk/codex/hook.ts"}
  ${tool "wstack-blind-run" "parts/blind/run.ts"}
  ${tool "idle-nudge" "programs/idle-nudge/idle-nudge.ts"}
''
