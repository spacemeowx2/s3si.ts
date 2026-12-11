#!/usr/bin/env -S deno run -A
/**
 * Install the repo-owned T3 durable workflow definitions into the local T3
 * home (`~/.t3/workflows` by default), or a destination passed as the first
 * argument.
 *
 * The workflows are plain ESM files loaded by the T3 server. The copy is
 * intentional: the running server reads its own folder and the repo remains
 * the reviewed source of truth.
 *
 * Usage:
 *   deno task workflows:install
 *   deno task workflows:install --dest /tmp/t3-workflows --dry-run
 */

import { copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const sourceDir = join(repoRoot, ".t3", "workflows");

function arg(name: string): string | undefined {
  const index = Deno.args.indexOf(name);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

const dest = resolve(
  arg("--dest") ??
    join(Deno.env.get("T3CODE_HOME") ?? join(homedir(), ".t3"), "workflows"),
);
const dryRun = Deno.args.includes("--dry-run");

await mkdir(dest, { recursive: true });

const installed: string[] = [];
for await (const entry of Deno.readDir(sourceDir)) {
  if (!entry.isFile || !/\.(?:mjs|js|ts|mts)$/.test(entry.name)) continue;
  const from = join(sourceDir, entry.name);
  const to = join(dest, entry.name);
  if (dryRun) {
    console.log(`would install ${from} -> ${to}`);
  } else {
    await copyFile(from, to);
    console.log(`installed ${entry.name} -> ${to}`);
  }
  installed.push(entry.name);
}

if (installed.length === 0) {
  console.error(`No workflow files found in ${sourceDir}`);
  Deno.exit(1);
}

console.log(
  `${
    dryRun ? "Would install" : "Installed"
  } ${installed.length} workflow file(s) into ${dest}.`,
);
