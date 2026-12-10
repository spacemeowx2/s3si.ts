import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PerformanceEvidence } from "./risk.ts";
import { runCmd } from "./worktree.ts";

export interface PerfSample {
  durationMs?: number;
  memoryMb?: number;
  binaryBytes?: number;
  frames?: number;
  perFrameMs?: number;
}

const FRAME_COUNT = 3_000;
const SAMPLE_RUNS = 3;

async function bundleBytes(targetDir: string): Promise<number | undefined> {
  const dir = join(targetDir, "gui", "resources", "bundle");
  let total = 0;
  let found = false;
  for (const name of ["s3si.js", "login-daemon.js"]) {
    try {
      total += (await Deno.stat(join(dir, name))).size;
      found = true;
    } catch {
      // bundle may not be built
    }
  }
  return found ? total : undefined;
}

async function ensureBundle(targetDir: string): Promise<void> {
  if ((await bundleBytes(targetDir)) !== undefined) return;
  const guiDir = join(targetDir, "gui");
  try {
    await Deno.stat(join(guiDir, "package.json"));
  } catch {
    return;
  }
  try {
    await Deno.stat(join(guiDir, "node_modules"));
  } catch {
    const install = await runCmd(
      "npm",
      ["ci", "--no-audit", "--no-fund"],
      guiDir,
    );
    if (!install.ok) return;
  }
  await runCmd("npm", ["run", "bundle:s3si"], guiDir);
}

interface TemporalModule {
  /** Present on main while the old HMM path is still the baseline. */
  HMMParams?: {
    load(path: string): Promise<unknown>;
  };
  OnlineFusion: new (
    paramsOrOptions?: unknown,
    options?: { maxFrames?: number },
  ) => { step(frame: Observation): unknown };
}

type Observation = {
  t: number;
  map: boolean;
  hud: boolean;
  menu: boolean;
  finish_banner: boolean;
  result_screen: boolean;
  timer: { visible: boolean; seconds: number } | null;
  death_banner: boolean | null;
  respawn: null;
  feed: FeedRow | null;
  feedRows: FeedRow[];
  overlay: null;
};

type FeedRow = {
  marker: string;
  victim: string;
  key: string;
  confidence: number;
};

/** Deterministic mix of real live_next states: HUD, menu, death, feed rows. */
function benchFrame(i: number): Observation {
  const t = i / 10;
  const phase = i % 120;
  const live = phase < 100;
  const dead = phase >= 112;
  const row = i % 20 === 0
    ? {
      marker: i % 40 === 0 ? "kill" : "death",
      victim: i % 40 === 0 ? "SquidPro" : "OctoFan",
      key: `row-${i}`,
      confidence: 0.92,
    }
    : null;
  return {
    t,
    map: false,
    hud: live,
    menu: !live && !dead,
    finish_banner: false,
    result_screen: false,
    timer: live ? { visible: true, seconds: 120 } : null,
    death_banner: dead,
    respawn: null,
    feed: row,
    feedRows: row ? [row] : [],
    overlay: null,
  };
}

/**
 * Real live_next workload: FeatureEncoder + HMM filter + feed tracker over a
 * deterministic 3,000-frame battle. Also measures the shipped uploader bundle.
 * The same machine measures main, so OS/JIT noise cancels out; when the base
 * sample is missing the gate reports `unmeasured` and never auto-merges.
 */
export async function measurePerf(targetDir: string): Promise<PerfSample> {
  await ensureBundle(targetDir);
  const temporal = await import(
    pathToFileURL(
      join(targetDir, "video-analyzer", "live_next", "temporal.ts"),
    ).href
  ) as TemporalModule;

  const params = temporal.HMMParams
    ? await temporal.HMMParams.load(
      join(targetDir, "video-analyzer", "temporal", "models", "hmm.json"),
    )
    : null;

  const run = () => {
    const fusion = params
      ? new temporal.OnlineFusion(params, { maxFrames: 64 })
      : new temporal.OnlineFusion({ maxFrames: 64 });
    for (let i = 0; i < FRAME_COUNT; i++) fusion.step(benchFrame(i));
  };

  run(); // warm-up
  const runs: number[] = [];
  for (let i = 0; i < SAMPLE_RUNS; i++) {
    const start = performance.now();
    run();
    runs.push(performance.now() - start);
  }
  runs.sort((a, b) => a - b);
  const durationMs = Math.round(runs[Math.floor(runs.length / 2)] * 100) / 100;
  const memoryMb = Math.round((Deno.memoryUsage().rss / 1_048_576) * 10) / 10;
  const bytes = await bundleBytes(targetDir);

  return {
    durationMs,
    memoryMb,
    binaryBytes: bytes,
    frames: FRAME_COUNT,
    perFrameMs: Math.round((durationMs / FRAME_COUNT) * 1000) / 1000,
  };
}

async function prepareBaseWorktree(
  targetDir: string,
  baseRef: string,
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const resolved = await runCmd("git", ["rev-parse", baseRef], targetDir);
  if (!resolved.ok) {
    throw new Error(`Cannot resolve base ref ${baseRef}: ${resolved.stderr}`);
  }
  const sha = resolved.stdout.trim();
  const dir = join(targetDir, "artifacts", "perf-base-worktree");
  await runCmd("git", ["worktree", "remove", "--force", dir], targetDir);
  const add = await runCmd(
    "git",
    ["worktree", "add", "--detach", dir, sha],
    targetDir,
  );
  if (!add.ok) {
    throw new Error(`git worktree add failed: ${add.stderr.slice(-800)}`);
  }
  return {
    dir,
    cleanup: async () => {
      await runCmd("git", ["worktree", "remove", "--force", dir], targetDir);
    },
  };
}

interface PerfArgs {
  target: string;
  baseRef: string;
  out: string;
  noBase: boolean;
  json: boolean;
  measureOnly: boolean;
}

function parseArgs(argv: string[]): PerfArgs {
  const args: PerfArgs = {
    target: ".",
    baseRef: "origin/main",
    out: "artifacts/perf.json",
    noBase: false,
    json: false,
    measureOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--target":
        args.target = argv[++i];
        break;
      case "--base-ref":
        args.baseRef = argv[++i];
        break;
      case "--out":
        args.out = argv[++i];
        break;
      case "--no-base":
        args.noBase = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--measure-only":
        args.measureOnly = true;
        break;
      case "--help":
      case "-h":
        console.log(`Performance evidence probe

Usage:
  deno task verify:perf [--target <dir>] [--base-ref origin/main] [--no-base]

Measures ID parsing + UUID generation duration, process RSS, and bundle bytes.
With a base ref, writes baseline/current samples for verify/pr-evidence.ts.`);
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  return args;
}

async function measureInChild(targetDir: string): Promise<PerfSample> {
  const script = import.meta.filename ?? resolve("verify/perf.ts");
  const res = await runCmd("deno", [
    "run",
    "-A",
    script,
    "--measure-only",
    "--json",
    "--target",
    targetDir,
  ], targetDir);
  if (!res.ok) {
    throw new Error(
      `perf child failed: ${(res.stderr || res.stdout).slice(-1000)}`,
    );
  }
  const line = res.stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as PerfSample;
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  const targetDir = resolve(args.target);

  if (args.measureOnly) {
    console.log(JSON.stringify(await measurePerf(targetDir)));
    return;
  }

  const current = await measureInChild(targetDir);

  let evidence: PerformanceEvidence;
  if (args.noBase) {
    evidence = { measured: false, verdict: "unknown", current };
  } else {
    let base: PerfSample | undefined;
    let baseWorktree: Awaited<ReturnType<typeof prepareBaseWorktree>> | null =
      null;
    try {
      baseWorktree = await prepareBaseWorktree(targetDir, args.baseRef);
      base = await measureInChild(baseWorktree.dir);
    } catch (err) {
      console.error(
        `warning: base perf probe failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      await baseWorktree?.cleanup().catch(() => undefined);
    }
    evidence = base
      ? {
        measured: true,
        baseline: base,
        current,
        thresholds: { durationPct: 15, memoryPct: 20, binaryPct: 2 },
      }
      : { measured: false, verdict: "unknown", current };
  }

  const outPath = resolve(args.out);
  await Deno.mkdir(dirname(outPath), { recursive: true });
  await Deno.writeTextFile(outPath, JSON.stringify(evidence, null, 2) + "\n");

  if (args.json) {
    console.log(JSON.stringify(evidence, null, 2));
  } else if (!evidence.measured) {
    console.log(
      `PERF: unmeasured (no baseline sample) current=${
        JSON.stringify(evidence.current ?? null)
      }`,
    );
    console.log(`Wrote ${outPath}`);
  } else {
    console.log(
      `PERF: baseline=${JSON.stringify(evidence.baseline ?? null)} current=${
        JSON.stringify(evidence.current ?? null)
      }`,
    );
    console.log(`Wrote ${outPath}`);
  }
}

if (import.meta.main) {
  await main();
}
