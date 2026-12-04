/**
  switchboard (switchboard/), packaged: its source with node_modules beside it, at
  $out/lib/switchboard, and switchboard-host, switchboard-say, sb and idle-nudge in $out/bin.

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
  depsHash = "sha256-nGkZ/eFBBdOYsnQJvJgC+euVc8YgmFSQMEIfkaKRvGM=";

  src = lib.fileset.toSource {
    root = ../switchboard;
    fileset = lib.fileset.unions [
      ../switchboard/package.json
      ../switchboard/bun.lock
      ../switchboard/src
      ../switchboard/hooks
      ../switchboard/deploy/agent-entrypoint.sh
    ];
  };

  # node_modules, as bun.lock pins it: production dependencies only, and no install scripts
  deps = stdenvNoCC.mkDerivation {
    name = "switchboard-node-modules";
    src = runCommand "switchboard-lock" { } ''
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
    installPhase = "cp -r node_modules $out";
    dontFixup = true;
    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = depsHash;
  };
in
runCommand "switchboard" { passthru = { inherit deps; }; } ''
  mkdir -p $out/lib $out/bin
  cp -r ${src} $out/lib/switchboard
  chmod -R u+w $out/lib/switchboard
  ln -s ${deps} $out/lib/switchboard/node_modules
  # sb, the front door's client (src/sb/cli.ts), bundled for Node: the front door hands it out at
  # /sb.mjs, and $out/bin/sb runs it
  mkdir -p $out/lib/switchboard/dist
  HOME=$TMPDIR ${bun}/bin/bun build $out/lib/switchboard/src/sb/bin.ts --target=node --outfile=$out/lib/switchboard/dist/sb.mjs
  cat > $out/bin/sb <<EOF
  #!${bash}/bin/bash
  exec ${bun}/bin/bun $out/lib/switchboard/dist/sb.mjs "\$@"
  EOF
  chmod +x $out/bin/sb
  for tool in host say; do
    cat > $out/bin/switchboard-$tool <<EOF
  #!${bash}/bin/bash
  exec ${bun}/bin/bun $out/lib/switchboard/src/$tool.ts "\$@"
  EOF
    chmod +x $out/bin/switchboard-$tool
  done
  # the idle nudge (src/programs/idle-nudge.ts), for a host that runs it beside each session
  cat > $out/bin/idle-nudge <<EOF
  #!${bash}/bin/bash
  exec ${bun}/bin/bun $out/lib/switchboard/src/programs/idle-nudge.ts "\$@"
  EOF
  chmod +x $out/bin/idle-nudge
''
