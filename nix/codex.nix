/**
  Codex, OpenAI's coding agent, for the agents that run on it (WSTACK_HARNESS=codex): the static
  binary from its release. Pinned here rather than taken from nixpkgs, which lags behind the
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
    url = "https://github.com/openai/codex/releases/download/rust-v${version}/codex-x86_64-unknown-linux-musl.tar.gz";
    hash = "sha256-vZg/KgUlzvc2KH6G7Mx0G1GGclLuqJHswpZ61sg+GRo=";
  };
  sourceRoot = ".";
  dontBuild = true;
  installPhase = ''
    install -D -m 0755 codex-x86_64-unknown-linux-musl $out/bin/codex
  '';
  meta = {
    description = "OpenAI's coding agent";
    homepage = "https://github.com/openai/codex";
    license = lib.licenses.asl20;
    platforms = [ "x86_64-linux" ];
    mainProgram = "codex";
  };
}
