// Builds the two JavaScript bundles that the GUI runs:
//
//   resources/bundle/s3si.js         the uploader (s3si.ts)
//   resources/bundle/login-daemon.js the JSON-RPC login service (src/daemon.ts)
//   resources/bundle/manifest.json   version, commit and SHA-256 of both
//
// The shell ships this copy, then downloads newer `s3si-bundle-*` releases
// into the user data directory without touching the app itself.
//
//   S3SI_VERSION=2026.12.4 deno task -f gui build-s3si
//
// Run from gui/: `deno run -A ./scripts/build-s3si.ts`

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const guiDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repoDir = resolve(guiDir, "..");
const outDir = join(guiDir, "resources", "bundle");

async function run(cmd: string, args: string[], cwd: string): Promise<string> {
  const out = await new Deno.Command(cmd, {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder().decode(out.stdout);
  const err = new TextDecoder().decode(out.stderr);
  if (!out.success) {
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${err || text}`);
  }
  return text.trim();
}

async function sha256(path: string): Promise<string> {
  const data = await Deno.readFile(path);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sourceVersion(): Promise<string> {
  try {
    const text = await Deno.readTextFile(join(repoDir, "src", "constant.ts"));
    const match = text.match(/S3SI_VERSION\s*=\s*"([^"]+)"/);
    return match?.[1] ?? "";
  } catch {
    return "";
  }
}

async function version(): Promise<string> {
  const explicit = Deno.env.get("S3SI_VERSION")?.trim();
  if (explicit) return explicit.replace(/^(s3si-bundle-|shell-v)/, "");
  // A shell release must bundle the uploader version it actually contains,
  // not the shell tag.
  const source = await sourceVersion();
  if (source) return source;
  try {
    const describe = await run("git", [
      "describe",
      "--tags",
      "--always",
      "--dirty",
    ], repoDir);
    return describe.replace(/^(s3si-bundle-|shell-v|gui-v)/, "").replace(
      /^v/,
      "",
    );
  } catch {
    return `0.0.0-dev.${Date.now()}`;
  }
}

async function commit(): Promise<string> {
  try {
    return await run("git", ["rev-parse", "HEAD"], repoDir);
  } catch {
    return "";
  }
}

async function bundle(entry: string, output: string) {
  console.log(`bundling ${entry} -> ${output}`);
  await Deno.mkdir(outDir, { recursive: true });
  await run(
    "deno",
    ["bundle", "--platform", "deno", "-o", output, entry],
    repoDir,
  );
}

async function main() {
  await Deno.mkdir(outDir, { recursive: true });
  await bundle("s3si.ts", join(outDir, "s3si.js"));
  await bundle("src/daemon.ts", join(outDir, "login-daemon.js"));

  const files = ["s3si.js", "login-daemon.js"];
  const manifestFiles: Record<string, { sha256: string; size: number }> = {};
  for (const name of files) {
    const path = join(outDir, name);
    const stat = await Deno.stat(path);
    manifestFiles[name] = { sha256: await sha256(path), size: stat.size };
  }

  const manifest = {
    version: await version(),
    commit: await commit(),
    createdAt: new Date().toISOString(),
    files: manifestFiles,
  };
  await Deno.writeTextFile(
    join(outDir, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );

  // A bundle that needs a network fetch at startup would break offline. Run
  // it with an empty DENO_DIR and --cached-only.
  const cache = await Deno.makeTempDir({ prefix: "s3si-cached-only-" });
  try {
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--cached-only", join(outDir, "s3si.js"), "--help"],
      cwd: repoDir,
      env: { DENO_DIR: cache, DENO_NO_UPDATE_CHECK: "1", NO_COLOR: "1" },
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!out.success) {
      throw new Error(
        "the bundle does not start with --cached-only and an empty DENO_DIR:\n" +
          new TextDecoder().decode(out.stderr),
      );
    }
  } finally {
    await Deno.remove(cache, { recursive: true }).catch(() => {});
  }

  console.log(
    `wrote s3si ${manifest.version} (${Object.keys(manifestFiles).join(", ")})`,
  );
}

await main();
