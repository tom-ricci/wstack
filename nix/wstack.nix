/**
  wstack, packaged: the workspace's sources (parts/ and programs/) with node_modules beside them,
  at $out/lib/wstack, and wstack-desk, wstack-say, sb and idle-nudge in $out/bin.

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

  # node_modules, as bun.lock pins it: production dependencies only, and no install scripts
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
    installPhase = "cp -r node_modules $out";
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
  ln -s ${deps} $out/lib/wstack/node_modules
  # sb, the front door's client (parts/front-door/cli.ts), bundled for Node: the front door hands
  # it out at /sb.mjs, and $out/bin/sb runs it
  mkdir -p $out/lib/wstack/dist
  HOME=$TMPDIR ${bun}/bin/bun build $out/lib/wstack/parts/front-door/bin.ts --target=node --outfile=$out/lib/wstack/dist/sb.mjs
  cat > $out/bin/sb <<EOF
  #!${bash}/bin/bash
  exec ${bun}/bin/bun $out/lib/wstack/dist/sb.mjs "\$@"
  EOF
  chmod +x $out/bin/sb
  ${tool "wstack-desk" "parts/desk/host.ts"}
  ${tool "wstack-say" "parts/desk/say.ts"}
  ${tool "idle-nudge" "programs/idle-nudge/idle-nudge.ts"}
''
