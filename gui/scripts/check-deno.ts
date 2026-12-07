// Fails a local build early, with a clear message, when the Deno runtime the
// app ships is missing.
//
// MyGo 1.0 signs resources/*/bin/deno with `macos.helperEntitlements` while it
// packages the app, and stops with "the resources hold no executable, library
// or bundle at bin/deno" when the file is absent. This check runs before
// `mygo build` and names the command that fetches it.
//
// Cross builds (`mygo build -platform ...`) still need the matching
// resources/<goos>-<goarch>/bin/deno for every target.

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const guiDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const resourcesDir = join(guiDir, "resources");

const os = Deno.build.os === "windows" ? "windows" : Deno.build.os;
const arch = Deno.build.arch === "aarch64" ? "arm64" : "amd64";
const target = `${os}-${arch}`;
const exe = os === "windows" ? "deno.exe" : "deno";
const deno = join(resourcesDir, target, "bin", exe);

try {
  const info = await Deno.stat(deno);
  if (info.isFile && info.size > 0) Deno.exit(0);
} catch {
  // Reported below.
}

console.error(`Missing the bundled Deno runtime for ${target}:\n  ${deno}`);
console.error(
  "\nMyGo 1.0 signs it with deno.entitlements while packaging the app and " +
    "fails the macOS build when it is missing.",
);
console.error(
  "Fetch it with:\n  npm run fetch:deno\n" +
    "or every platform with:\n  npm run fetch:deno -- --all",
);
Deno.exit(1);
