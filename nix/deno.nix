{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
  autoPatchelfHook,
  stdenv,
}:

# Use the official release until nixpkgs ships Deno 2.9.9 or later.
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "deno";
  version = "2.9.9";

  src = fetchurl {
    url = "https://github.com/denoland/deno/releases/download/v${finalAttrs.version}/deno-x86_64-unknown-linux-gnu.zip";
    hash = "sha256-ltBxp+/jEE86q2ZepM/XvoJoqbDh7NtGSLAQjakd2Qk=";
  };

  nativeBuildInputs = [ unzip autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];
  sourceRoot = ".";
  installPhase = ''
    runHook preInstall
    install -Dm755 deno "$out/bin/deno"
    runHook postInstall
  '';

  meta = {
    license = lib.licenses.mit;
    mainProgram = "deno";
    platforms = [ "x86_64-linux" ];
  };
})
