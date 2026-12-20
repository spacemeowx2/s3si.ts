/**
 * `deno task verify:fast` — the fast pre-PR gate for the verify-s3si loop.
 *
 * It composes existing repository gates instead of reimplementing them:
 *   1. Tracked support claims (`verify:support`)
 *   2. Feature Map tree drift check (`verify:features`)
 *   3. live_next static lint (`verify:live-lint`)
 *   4. root Deno tests (`deno test`: src/, worker, proof + skill tests)
 *   5. verify:self + video-analyzer tests (`deno task test`)
 *   6. native GUI Go tests (`go test -count=1 ./...` in gui/)
 *   7. strict golden-observation kernel replay:
 *      - first check the observation directory (`S3SI_GOLDEN_OBS_DIR`, default
 *        /Volumes/SSD/s3si-golden-observations) for real `*.jsonl` streams;
 *      - when streams exist, use `replay:golden` if that task exists (PR #192
 *        adds it), else `replay:kernel -- <inputs> --strict-freshness`;
 *      - when the directory is absent/empty, fall back to the checked-in
 *        fixtures via `replay:kernel -- --strict-freshness` (never run
 *        `replay:golden` with a literal unmatched glob: its `sh` loop has no
 *        `nullglob` and would pass `*.jsonl` to kernel_replay.ts).
 */
import { join, resolve } from "node:path";
import { REPO_ROOT, runCmd } from "./worktree.ts";

export interface Step {
  name: string;
  cmd: string;
  args: string[];
  cwd: string;
  showOutput?: boolean;
}

export interface GoldenReplayOptions {
  obsDir?: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readTasks(root: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(
      await Deno.readTextFile(join(root, "deno.json")),
    ) as {
      tasks?: Record<string, string>;
    };
    return parsed.tasks ?? {};
  } catch {
    return {};
  }
}

export async function goldenReplayStep(
  root: string,
  opts: GoldenReplayOptions = {},
): Promise<Step> {
  const tasks = await readTasks(root);
  const obsDir = opts.obsDir ?? Deno.env.get("S3SI_GOLDEN_OBS_DIR") ??
    "/Volumes/SSD/s3si-golden-observations";
  const inputs: string[] = [];
  if (await exists(obsDir)) {
    for await (const entry of Deno.readDir(obsDir)) {
      if (entry.isFile && entry.name.endsWith(".jsonl")) {
        inputs.push(join(obsDir, entry.name));
      }
    }
    inputs.sort();
  }
  if (inputs.length === 0) {
    return {
      name: "Golden observation replay (fixtures; no observation dir streams)",
      cmd: Deno.execPath(),
      args: ["task", "replay:kernel", "--", "--strict-freshness"],
      cwd: root,
    };
  }
  if (typeof tasks["replay:golden"] === "string") {
    return {
      name:
        `Golden observation replay (${inputs.length} stream(s) via deno task replay:golden)`,
      cmd: Deno.execPath(),
      args: ["task", "replay:golden"],
      cwd: root,
    };
  }
  const args = ["task", "replay:kernel", "--"];
  for (const input of inputs) args.push("--input", input);
  args.push("--strict-freshness");
  return {
    name:
      `Golden observation replay (${inputs.length} stream(s) via replay:kernel --strict-freshness)`,
    cmd: Deno.execPath(),
    args,
    cwd: root,
  };
}

function tail(text: string, maxLines = 50): string {
  const lines = text.trimEnd().split("\n");
  if (lines.length <= maxLines) return text.trimEnd();
  return [
    `... (${lines.length - maxLines} line(s) omitted)`,
    ...lines.slice(-maxLines),
  ].join("\n");
}

export async function runFastGate(root: string = REPO_ROOT): Promise<boolean> {
  const repo = resolve(root);
  const steps: Step[] = [
    {
      name: "Support case evidence (open cases stay open)",
      cmd: Deno.execPath(),
      args: ["task", "verify:support"],
      cwd: repo,
      showOutput: true,
    },
    {
      name: "Feature Map tree drift check",
      cmd: Deno.execPath(),
      args: ["task", "verify:features"],
      cwd: repo,
    },
    {
      name: "live_next static lint",
      cmd: Deno.execPath(),
      args: ["task", "verify:live-lint"],
      cwd: repo,
    },
    {
      name: "Root Deno tests (src, worker, proof, skill/doctor)",
      cmd: Deno.execPath(),
      args: ["test"],
      cwd: repo,
    },
    {
      name: "verify:self + video-analyzer tests (deno task test)",
      cmd: Deno.execPath(),
      args: ["task", "test"],
      cwd: repo,
    },
    {
      name: "Native GUI Go tests (go test -count=1 ./...)",
      cmd: "go",
      args: ["test", "-count=1", "./..."],
      cwd: join(repo, "gui"),
    },
    await goldenReplayStep(repo),
  ];

  const startedAll = performance.now();
  console.log(`verify:fast — ${repo}`);
  let passed = 0;
  for (const step of steps) {
    const started = performance.now();
    const res = await runCmd(step.cmd, step.args, step.cwd);
    const ms = Math.round(performance.now() - started);
    if (res.ok) {
      passed++;
      if (step.showOutput) console.log(res.stdout.trim());
      console.log(
        `[PASS] ${step.name} (${ms}ms)`,
      );
      continue;
    }
    console.log(`[FAIL] ${step.name} (${ms}ms, exit ${res.code})`);
    console.log(`  cwd: ${step.cwd}`);
    console.log(`  cmd: ${step.cmd} ${step.args.join(" ")}`);
    const output = [res.stdout, res.stderr].filter(Boolean).join("\n");
    if (output.trim()) {
      console.log(
        tail(output, 60).split("\n").map((line) => `  | ${line}`).join("\n"),
      );
    }
    console.log(
      `\nResult: FAIL after ${passed}/${steps.length} passing step(s) (${
        Math.round(performance.now() - startedAll)
      }ms)`,
    );
    return false;
  }
  console.log(
    `Result: PASS — ${passed}/${steps.length} steps (${
      Math.round(performance.now() - startedAll)
    }ms)`,
  );
  return true;
}

async function main(): Promise<void> {
  let root = REPO_ROOT;
  for (const arg of Deno.args) {
    if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: deno task verify:fast [--root=<path>]\nRuns support checks, tree check, live lint, Deno tests, analyzer tests, Go tests and strict golden-observation replay.",
      );
      return;
    } else if (arg.startsWith("--root=")) {
      root = resolve(arg.slice("--root=".length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  const ok = await runFastGate(root);
  if (!ok) Deno.exit(1);
}

if (import.meta.main) await main();
