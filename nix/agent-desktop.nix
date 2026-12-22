/**
  agent-desktop (agent-browser.dev/desktop), with which an agent reads and drives the apps on its
  desktop through their accessibility tree: the build from its release. Bump the version and the
  hash together.
*/
{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
}:
stdenv.mkDerivation rec {
  pname = "agent-desktop";
  version = "1.4.1";
  src = fetchurl {
    url = "https://github.com/vercel-labs/agent-desktop/releases/download/v${version}/agent-desktop-v${version}-x86_64-unknown-linux-gnu.tar.gz";
    hash = "sha256-wj/k5LzFncN3VIKmI8c8eYTGKy+N0P/ewKkua+v/ZgU=";
  };
  sourceRoot = ".";
  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];
  dontBuild = true;
  installPhase = ''
    install -D -m 0755 agent-desktop $out/bin/agent-desktop
  '';
  meta = {
    description = "Computer use for AI agents, through the accessibility tree";
    homepage = "https://github.com/vercel-labs/agent-desktop";
    license = lib.licenses.asl20;
    platforms = [ "x86_64-linux" ];
    mainProgram = "agent-desktop";
  };
}
