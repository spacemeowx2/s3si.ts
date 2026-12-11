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
 * Subdirectories (for example `.t3/workflows/lib/`) are mirrored too, so the
 * installed workflow can import its shared, unit-tested decision logic.
 *
 * Usage:
 *   deno task workflows:install
 *   deno task workflows:install --dest /tmp/t3-workflows --dry-run
 */

import { copyFile, mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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

async function collect(dir: string): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collect(full));
      continue;
    }
    if (!entry.isFile) continue;
    if (!/\.(?:mjs|js|ts|mts)$/.test(entry.name)) continue;
    files.push(full);
  }
  return files.sort();
}

const sources = await collect(sourceDir);
if (sources.length === 0) {
  console.error(`No workflow files found in ${sourceDir}`);
  Deno.exit(1);
}

let installed = 0;
for (const from of sources) {
  const rel = relative(sourceDir, from);
  const to = join(dest, rel);
  await mkdir(dirname(to), { recursive: true });
  if (dryRun) {
    console.log(`would install ${from} -> ${to}`);
  } else {
    await copyFile(from, to);
    console.log(`installed ${rel} -> ${to}`);
  }
  installed += 1;
}

console.log(
  `${
    dryRun ? "Would install" : "Installed"
  } ${installed} workflow file(s) into ${dest}.`,
);
