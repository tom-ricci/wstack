/**
  Codex, OpenAI's coding agent, for the agents that run on it (WSTACK_HARNESS=codex): the static
  build from its release, as its package (codex-package: bin/codex beside the helpers it spawns,
  codex-code-mode-host for the model's tool calls above all, plus rg and bwrap). The codex binary
  alone runs, but every tool call the model makes fails ("failed to spawn code-mode host"). The
  voice host is left out. Pinned here rather than taken from nixpkgs, which lags behind the
  releases a new model needs (GPT-6.3 Astra needs 0.177.0 or later). Codex ships several releases a
  week; bump the version and the hash together, and run the desk's Codex tests
  (CODEX_BIN=… bun test parts/desk/codex) against the new one.
*/
{
  lib,
  stdenvNoCC,
  fetchurl,
}:
stdenvNoCC.mkDerivation rec {
  pname = "codex";
  version = "0.177.3";
  src = fetchurl {
    url = "https://github.com/openai/codex/releases/download/rust-v${version}/codex-package-x86_64-unknown-linux-musl.tar.gz";
    hash = "sha256-OFrSO6blyD/s09uo4B8Dsao/htGD4IKKDnr4aZ8NuFA=";
  };
  sourceRoot = ".";
  dontBuild = true;
  installPhase = ''
    mkdir -p $out
    cp -r bin codex-path codex-package.json $out/
    mkdir -p $out/codex-resources
    cp codex-resources/bwrap $out/codex-resources/
  '';
  meta = {
    description = "OpenAI's coding agent";
    homepage = "https://github.com/openai/codex";
    license = lib.licenses.asl20;
    platforms = [ "x86_64-linux" ];
    mainProgram = "codex";
  };
}
