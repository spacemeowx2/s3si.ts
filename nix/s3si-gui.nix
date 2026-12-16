{
  lib,
  stdenv,
  fetchurl,
  dpkg,
  autoPatchelfHook,
  wrapGAppsHook4,
  makeWrapper,
  cairo,
  fontconfig,
  gdk-pixbuf,
  glib,
  glib-networking,
  gtk4,
  gtk4-layer-shell,
  harfbuzz,
  libsecret,
  libsoup_3,
  libx11,
  pango,
  vulkan-loader,
  wayland,
  webkitgtk_6_0,
  deno,
  ffmpeg-headless,
  xdg-utils,
  nix-update-script,
  # Optional local/prebuilt .deb. Release checks pass the exact artifact that
  # will be published, so Nix can validate it before the release exists.
  # Not named `src`: callPackage would auto-fill it from nixpkgs' `src` alias.
  debSrc ? null,
}:

let
  runtimeLibs = [
    cairo
    fontconfig
    gdk-pixbuf
    glib
    gtk4
    gtk4-layer-shell
    harfbuzz
    libsecret
    libsoup_3
    libx11
    pango
    stdenv.cc.cc.lib
    vulkan-loader
    wayland
    webkitgtk_6_0
  ];
in
stdenv.mkDerivation (finalAttrs: {
  pname = "s3si-gui";
  version = "0.11.3";

  src = if debSrc != null then debSrc else fetchurl {
    url = "https://github.com/spacemeowx2/s3si.ts/releases/download/shell-v${finalAttrs.version}/s3si_${finalAttrs.version}_amd64.deb";
    hash = "sha256-iy4qysXNaSCtewEHkTLQ67jGnw43/vAcW30JuqlvQ3I=";
  };

  nativeBuildInputs = [
    dpkg
    autoPatchelfHook
    wrapGAppsHook4
    makeWrapper
  ];

  buildInputs = runtimeLibs ++ [ glib-networking ];

  dontWrapGApps = true;
  dontStrip = true;

  unpackPhase = ''
    runHook preUnpack
    dpkg-deb -x "$src" .
    runHook postUnpack
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/bin $out/libexec/s3si/bin $out/share
    cp -r opt/s3si/s3si opt/s3si/bundle opt/s3si/live opt/s3si/icon.png opt/s3si/tray.png $out/libexec/s3si/
    ln -s ${lib.getExe deno} $out/libexec/s3si/bin/deno

    cp -r usr/share/applications usr/share/icons $out/share/
    substituteInPlace $out/share/applications/s3si.desktop \
      --replace-fail "Exec=/opt/s3si/s3si" "Exec=s3si"

    runHook postInstall
  '';

  postFixup = ''
    makeWrapper $out/libexec/s3si/s3si $out/bin/s3si \
      "''${gappsWrapperArgs[@]}" \
      --prefix PATH : "${
        lib.makeBinPath [
          deno
          ffmpeg-headless
          xdg-utils
        ]
      }" \
      --suffix LD_LIBRARY_PATH : "${lib.makeLibraryPath runtimeLibs}" \
      --set-default WEBKIT_DISABLE_DMABUF_RENDERER 1
  '';

  passthru = {
    dataDir = ".config/s3si";
    updateScript = nix-update-script {
      extraArgs = [
        "--flake"
        "--version-regex"
        "^shell-v(.*)$"
      ];
    };
  };

  meta = {
    description = "Desktop GUI for exporting Splatoon 3 battles from SplatNet to stat.ink and Splashcat";
    homepage = "https://github.com/spacemeowx2/s3si.ts";
    downloadPage = "https://github.com/spacemeowx2/s3si.ts/releases";
    changelog = "https://github.com/spacemeowx2/s3si.ts/releases/tag/shell-v${finalAttrs.version}";
    license = lib.licenses.gpl3Only;
    sourceProvenance = with lib.sourceTypes; [ binaryNativeCode ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "s3si";
  };
})
