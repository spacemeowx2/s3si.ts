// Downloads the Deno runtime that the app ships, so uploads never depend on
// Deno's installer, updater or the user's PATH.
//
//   deno run -A ./scripts/fetch-deno.ts                 # this machine
//   deno run -A ./scripts/fetch-deno.ts --all           # every release target
//   deno run -A ./scripts/fetch-deno.ts --target darwin-arm64
//   DENO_VERSION=2.9.8 deno run -A ./scripts/fetch-deno.ts
//
// Files land in resources/<goos>-<goarch>/bin/deno(.exe), which is exactly
// where the bundled app looks for them.

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const guiDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const resourcesDir = join(guiDir, "resources");

const DENO_VERSION = Deno.env.get("DENO_VERSION")?.trim() || "2.9.8";

const TARGETS: Record<string, { asset: string; exe: string }> = {
  "windows-amd64": { asset: "x86_64-pc-windows-msvc", exe: "deno.exe" },
  "windows-arm64": { asset: "aarch64-pc-windows-msvc", exe: "deno.exe" },
  "darwin-amd64": { asset: "x86_64-apple-darwin", exe: "deno" },
  "darwin-arm64": { asset: "aarch64-apple-darwin", exe: "deno" },
  "linux-amd64": { asset: "x86_64-unknown-linux-gnu", exe: "deno" },
  "linux-arm64": { asset: "aarch64-unknown-linux-gnu", exe: "deno" },
};

function currentTarget(): string {
  const os = Deno.build.os === "windows" ? "windows" : Deno.build.os;
  const arch = Deno.build.arch === "aarch64" ? "arm64" : "amd64";
  return `${os}-${arch}`;
}

function parseArgs(): { targets: string[]; force: boolean } {
  const args = [...Deno.args];
  let targets: string[] = [];
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--all") {
      targets = Object.keys(TARGETS);
    } else if (arg === "--force" || arg === "-f") {
      force = true;
    } else if (arg === "--target") {
      const value = args[++i];
      if (!value) throw new Error("--target needs a value such as darwin-arm64");
      targets.push(value);
    } else if (arg?.startsWith("--target=")) {
      targets.push(arg.slice("--target=".length));
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: fetch-deno.ts [--all] [--force] [--target <goos-goarch>]");
      Deno.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (targets.length === 0) targets = [currentTarget()];
  for (const t of targets) {
    if (!TARGETS[t]) {
      throw new Error(`unknown target ${t}; expected one of ${Object.keys(TARGETS).join(", ")}`);
    }
  }
  return { targets, force };
}

async function run(cmd: string, args: string[]) {
  const out = await new Deno.Command(cmd, { args, stdout: "inherit", stderr: "inherit" }).output();
  if (!out.success) throw new Error(`${cmd} ${args.join(" ")} failed (${out.code})`);
}

async function unzip(zip: string, dest: string) {
  await Deno.mkdir(dest, { recursive: true });
  if (Deno.build.os === "windows") {
    // Expand-Archive hits a .NET overload bug on some PowerShell 7 runners.
    // Windows ships bsdtar, which extracts the Deno zip reliably.
    try {
      await run("tar", ["-xf", zip, "-C", dest]);
      return;
    } catch {
      // Fall back to .NET's two-argument extraction, which avoids the
      // three-argument overload Expand-Archive uses.
      await Deno.remove(dest, { recursive: true }).catch(() => {});
      const quote = (value: string) => value.replace(/'/g, "''");
      await run("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${quote(zip)}', '${quote(dest)}')`,
      ]);
      return;
    }
  }
  try {
    await run("unzip", ["-o", "-q", zip, "-d", dest]);
  } catch {
    await run("tar", ["-xf", zip, "-C", dest]);
  }
}

async function fetchTarget(target: string, force: boolean) {
  const meta = TARGETS[target];
  if (!meta) return;
  const dir = join(resourcesDir, target, "bin");
  const dest = join(dir, meta.exe);
  const existing = await Deno.stat(dest).catch(() => null);
  if (existing && !force) {
    const out = await new Deno.Command(dest, { args: ["--version"], stdout: "piped", stderr: "piped" })
      .output()
      .catch(() => null);
    if (out?.success) {
      const line = new TextDecoder().decode(out.stdout).split("\n")[0];
      console.log(`${target}: ${line} already present`);
      return;
    }
  }

  const asset = `deno-${meta.asset}.zip`;
  const url = `https://github.com/denoland/deno/releases/download/v${DENO_VERSION}/${asset}`;
  const tmp = await Deno.makeTempDir({ prefix: `deno-${target}-` });
  try {
    const zip = join(tmp, asset);
    console.log(`${target}: downloading Deno ${DENO_VERSION}`);
    const resp = await fetch(url, { redirect: "follow" });
    if (!resp.ok) throw new Error(`${url}: HTTP ${resp.status}`);
    await Deno.writeFile(zip, new Uint8Array(await resp.arrayBuffer()));
    const unpacked = join(tmp, "unpacked");
    await unzip(zip, unpacked);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.copyFile(join(unpacked, meta.exe), dest);
    if (Deno.build.os !== "windows") {
      await Deno.chmod(dest, 0o755);
    }
    const version = await new Deno.Command(dest, { args: ["--version"], stdout: "piped" }).output();
    console.log(`${target}: ${new TextDecoder().decode(version.stdout).split("\n")[0]}`);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

const { targets, force } = parseArgs();
for (const target of targets) {
  await fetchTarget(target, force);
}
