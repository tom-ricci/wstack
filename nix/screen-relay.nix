/**
  screen-relay (screen-relay.dev), which streams an agent's desktop to a browser and takes its mouse and
  keyboard: the npm package, with its engine built here for Wayland alone, beside the CLI, where
  the CLI looks first (its own `screen-relay install` builds it with the system's package manager).
  Software H.264 (x264), so no GPU. Young, and still changing between releases: bump the version
  and both hashes together, and try the desktop image.
*/
{
  lib,
  buildNpmPackage,
  fetchFromGitHub,
  makeWrapper,
  pkg-config,
  wayland-scanner,
  wayland,
  libxkbcommon,
  x264,
  opus,
  openssl,
  libpulseaudio,
  libwebsockets,
  zlib,
  nodejs,
  util-linuxMinimal,
}:
buildNpmPackage rec {
  pname = "screen-relay";
  version = "0.2.0";
  src = fetchFromGitHub {
    owner = "vercel-labs";
    repo = "screen-relay";
    rev = "v${version}";
    hash = "sha256-JLxdaekLeCFzu5/hZixrjhyjYIxnd4w+QkhHWXBf8ws=";
  };
  # a keyboard button for phones, and typed text that reaches Chromium: it ignores most of the spare keys
  # that screen-relay types capitals and symbols with, so those went missing. Drop each part once
  # screen-relay has it
  patches = [ ./screen-relay-phone-keyboard.patch ];
  npmDepsHash = "sha256-xV+2xbEVA2vUDR2uSCDUP0ZyjmKYT9nbYG6HjSyxB3o=";
  npmFlags = [ "--ignore-scripts" ];
  nativeBuildInputs = [
    makeWrapper
    pkg-config
    wayland-scanner
  ];
  buildInputs = [
    wayland
    libxkbcommon
    x264
    opus
    openssl
    libpulseaudio
    libwebsockets
    zlib
  ];
  postBuild = ''
    make -j$NIX_BUILD_CORES BACKENDS=wayland HWENC=0 WAYLAND_SCANNER=wayland-scanner relay-engine
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/screen-relay
    cp -r dist package.json skills $out/lib/screen-relay/
    install -m 0755 relay-engine $out/lib/screen-relay/dist/cli/relay-engine
    # it runs the engine through setpriv
    makeWrapper ${nodejs}/bin/node $out/bin/screen-relay \
      --add-flags $out/lib/screen-relay/dist/cli/relay.mjs \
      --prefix PATH : ${lib.makeBinPath [ util-linuxMinimal ]}
    runHook postInstall
  '';
  meta = {
    description = "Streams a desktop to a browser, and takes its mouse and keyboard";
    homepage = "https://github.com/vercel-labs/screen-relay";
    license = lib.licenses.asl20;
    platforms = lib.platforms.linux;
    mainProgram = "screen-relay";
  };
}
