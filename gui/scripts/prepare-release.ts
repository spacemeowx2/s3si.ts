// Downloads the .deb produced by the "Prepare release" workflow, pins its
// SHA-256 in nix/s3si-gui.nix, and records the artifact metadata that the
// release workflow will reuse.
//
//   gh workflow run prepare-release.yaml -f version=0.9.0 --ref <branch>
//   cd gui && npm run prepare:release -- --version 0.9.0 --run-id <run-id>
//
// Commit nix/s3si-gui.nix and nix/release-artifact.json in the same release PR.
// The Nix check builds that exact .deb, and the tag workflow re-downloads it
// instead of rebuilding, so the published installer matches the hash.

import { join } from "node:path";
import { fileURLToPath } from "node:url";

function flag(name: string): string | undefined {
  const index = Deno.args.indexOf(`--${name}`);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

async function findDeb(dir: string): Promise<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) {
      const nested = await findDeb(path);
      if (nested) return nested;
    } else if (entry.name.endsWith(".deb")) {
      return path;
    }
  }
  return "";
}

async function ghJSON(args: string[]): Promise<{ artifacts?: Array<{ id: number; name: string }> }> {
  const result = await new Deno.Command("gh", {
    args,
    cwd: root,
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!result.success) {
    console.error(`gh ${args.join(" ")} failed`);
    Deno.exit(1);
  }
  return JSON.parse(new TextDecoder().decode(result.stdout));
}

async function sha256(path: string): Promise<{ hex: string; sri: string }> {
  const bytes = await Deno.readFile(path);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return { hex, sri: `sha256-${btoa(binary)}` };
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const version = flag("version");
const runId = flag("run-id");
const debPath = flag("deb");
const artifact = flag("artifact") ?? (version ? `s3si-deb-${version}` : "");

if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("Usage: npm run prepare:release -- --version 0.9.0 (--run-id <id> | --deb <path>)");
  Deno.exit(1);
}
if (!debPath && !runId) {
  console.error("Pass either --run-id <id> (download the artifact) or --deb <path>.");
  Deno.exit(1);
}

let deb = debPath ?? "";
if (!deb) {
  const dir = await Deno.makeTempDir({ prefix: "s3si-release-" });
  const artifacts = await ghJSON([
    "api",
    `repos/{owner}/{repo}/actions/runs/${runId}/artifacts`,
  ]);
  const match = (artifacts.artifacts ?? []).find((item: { name: string }) => item.name === artifact);
  if (!match) {
    console.error(`No artifact named ${artifact} in run ${runId}`);
    Deno.exit(1);
  }
  const zipPath = join(dir, "artifact.zip");
  const zip = await new Deno.Command("gh", {
    args: ["api", `repos/{owner}/{repo}/actions/artifacts/${match.id}/zip`],
    cwd: root,
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!zip.success) {
    console.error(`gh api could not download artifact ${match.id}`);
    Deno.exit(1);
  }
  await Deno.writeFile(zipPath, zip.stdout);
  const unzip = await new Deno.Command("unzip", {
    args: ["-o", zipPath, "-d", dir],
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!unzip.success) {
    console.error("unzip failed");
    Deno.exit(1);
  }
  deb = await findDeb(dir);
  if (!deb) {
    console.error(`No .deb found in the ${artifact} artifact`);
    Deno.exit(1);
  }
}

const name = deb.split("/").pop() ?? "";
if (!name.includes(version)) {
  console.warn(`Warning: ${name} does not contain version ${version}`);
}

const { hex, sri } = await sha256(deb);

const nixPath = join(root, "nix", "s3si-gui.nix");
const nixText = await Deno.readTextFile(nixPath);
if (!/version = "[^"]+";/.test(nixText) || !/hash = "sha256-[^"]+";/.test(nixText)) {
  console.error("Could not find version/hash in nix/s3si-gui.nix");
  Deno.exit(1);
}
const nextNix = nixText
  .replace(/version = "[^"]+";/, `version = "${version}";`)
  .replace(/hash = "sha256-[^"]+";/, `hash = "${sri}";`);
await Deno.writeTextFile(nixPath, nextNix);

const metadata = {
  version,
  tag: `shell-v${version}`,
  runId: runId ? Number(runId) : null,
  artifact,
  sha256: hex,
};
await Deno.writeTextFile(
  join(root, "nix", "release-artifact.json"),
  `${JSON.stringify(metadata, null, 2)}\n`,
);

console.log(`Prepared ${name}`);
console.log(`  version: ${version}`);
console.log(`  sha256:  ${hex}`);
console.log(`  sri:     ${sri}`);
console.log("");
console.log("Next:");
console.log("  git add nix/s3si-gui.nix nix/release-artifact.json");
console.log(`  git commit -m "chore(gui): release shell-v${version}"`);
console.log("  git push   # keep this in the release PR");
console.log(`After merge, tag shell-v${version}; the release workflow reuses this .deb.`);
