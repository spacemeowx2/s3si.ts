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

/**
 * One timed pass covers 30,000 deterministic frames (10x the original 3,000)
 * so V8 JIT/GC and OS scheduling noise is small relative to the sample.
 */
export const FRAME_COUNT = 30_000;
export const WARMUP_RUNS = 3;
export const SAMPLE_RUNS = 5;
/** Alternating base-first / current-first paired rounds, aggregated by median. */
export const PAIR_ROUNDS = 6;
/** Unchanged regression policy: duration +15%, RSS +20%, bundle size +2%. */
export const PERF_THRESHOLDS: NonNullable<
  PerformanceEvidence["thresholds"]
> = { durationPct: 15, memoryPct: 20, binaryPct: 2 };

export type PerfRole = "base" | "current";

export interface PerfRound {
  round: number;
  order: PerfRole[];
}

export interface PerfMeasurement {
  round: number;
  role: PerfRole;
  sample: PerfSample;
}

export interface PerfSessionOptions {
  currentDir: string;
  /** `null` means a single unpaired current-only measurement. */
  baseDir: string | null;
  rounds?: number;
  /** Must finish all build/install work before any timing starts. */
  prepare: (
    dirs: { currentDir: string; baseDir: string | null },
  ) => void | Promise<void>;
  measure: (
    targetDir: string,
    meta: { round: number; role: PerfRole },
  ) => PerfSample | Promise<PerfSample>;
}

export interface PerfSessionResult {
  current: PerfSample;
  baseline?: PerfSample;
  rounds: number;
  order: PerfRole[][];
  measurements: PerfMeasurement[];
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function median(values: number[]): number {
  if (values.length === 0) {
    throw new Error("median requires at least one value");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * Per-frame latency in milliseconds. Six decimals keep sub-microsecond
 * precision instead of rounding a ~0.0004 ms/frame signal down to zero.
 */
export function perFrameMsFor(
  durationMs: number,
  frames: number = FRAME_COUNT,
): number {
  return Math.round((durationMs / frames) * 1_000_000) / 1_000_000;
}

export function aggregatePerfSamples(samples: PerfSample[]): PerfSample {
  if (samples.length === 0) {
    throw new Error("aggregatePerfSamples requires at least one sample");
  }
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  const durations = samples.map((s) => s.durationMs).filter(finite);
  const memories = samples.map((s) => s.memoryMb).filter(finite);
  const binaries = samples.map((s) => s.binaryBytes).filter(finite);
  const frames =
    samples.find((s) => finite(s.frames) && s.frames > 0)?.frames ??
      FRAME_COUNT;
  const durationMs = durations.length
    ? roundTo(median(durations), 2)
    : undefined;
  return {
    durationMs,
    memoryMb: memories.length ? roundTo(median(memories), 1) : undefined,
    binaryBytes: binaries.length ? Math.round(median(binaries)) : undefined,
    frames,
    perFrameMs: durationMs !== undefined
      ? perFrameMsFor(durationMs, frames)
      : undefined,
  };
}

export function planPerfRounds(
  opts: { rounds?: number; paired: boolean },
): PerfRound[] {
  if (!opts.paired) return [{ round: 1, order: ["current"] }];
  const rounds = Math.max(1, Math.floor(opts.rounds ?? PAIR_ROUNDS));
  return Array.from({ length: rounds }, (_, index) => ({
    round: index + 1,
    order: index % 2 === 0 ? ["base", "current"] : ["current", "base"],
  }));
}

/**
 * Prepare both targets first, then run alternating paired rounds and take the
 * per-role median. Alternation cancels monotonic warm-up/load drift; a pure
 * median makes one noisy pass unable to trip the 15% gate.
 */
export async function runPerfSession(
  opts: PerfSessionOptions,
): Promise<PerfSessionResult> {
  const paired = opts.baseDir !== null;
  const plan = planPerfRounds({ rounds: opts.rounds, paired });
  await opts.prepare({
    currentDir: opts.currentDir,
    baseDir: opts.baseDir,
  });
  const samples: Record<PerfRole, PerfSample[]> = { base: [], current: [] };
  const measurements: PerfMeasurement[] = [];
  for (const round of plan) {
    for (const role of round.order) {
      let dir: string;
      if (role === "base") {
        if (opts.baseDir === null) {
          throw new Error("base role requested without a base target");
        }
        dir = opts.baseDir;
      } else {
        dir = opts.currentDir;
      }
      const sample = await opts.measure(dir, { round: round.round, role });
      samples[role].push(sample);
      measurements.push({ round: round.round, role, sample });
    }
  }
  return {
    current: aggregatePerfSamples(samples.current),
    baseline: paired ? aggregatePerfSamples(samples.base) : undefined,
    rounds: plan.length,
    order: plan.map((round) => round.order),
    measurements,
  };
}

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

/**
 * Permanent build preparation: run once for each target before any timing.
 * `measurePerf` / `--measure-only` deliberately never invokes npm or bundling.
 */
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
 * deterministic 30,000-frame battle, fully warmed before the timed passes.
 * Also reports the shipped uploader bundle bytes. Bundle preparation happens
 * outside this timing path; the same machine measures both sides in
 * alternating paired rounds, so OS/JIT noise cancels out.
 */
export async function measurePerf(targetDir: string): Promise<PerfSample> {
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

  for (let i = 0; i < WARMUP_RUNS; i++) run();
  const runs: number[] = [];
  for (let i = 0; i < SAMPLE_RUNS; i++) {
    const start = performance.now();
    run();
    runs.push(performance.now() - start);
  }
  const durationMs = roundTo(median(runs), 2);
  const memoryMb = roundTo(Deno.memoryUsage().rss / 1_048_576, 1);
  const bytes = await bundleBytes(targetDir);

  return {
    durationMs,
    memoryMb,
    binaryBytes: bytes,
    frames: FRAME_COUNT,
    perFrameMs: perFrameMsFor(durationMs, FRAME_COUNT),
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

Measures live_next HMM/fusion throughput, process RSS, and bundle bytes over
${FRAME_COUNT} deterministic frames after ${WARMUP_RUNS} warm-ups (${SAMPLE_RUNS} timed
passes per child). With a base ref, both bundles are prepared before timing
and ${PAIR_ROUNDS} alternating base-first/current-first rounds are compared by median.
With --base-ref writes baseline/current samples for verify/pr-evidence.ts.`);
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  const targetDir = resolve(args.target);

  if (args.measureOnly) {
    console.log(JSON.stringify(await measurePerf(targetDir)));
    return;
  }

  let evidence: PerformanceEvidence;
  let baseWorktree: Awaited<ReturnType<typeof prepareBaseWorktree>> | null =
    null;

  if (args.noBase) {
    const session = await runPerfSession({
      currentDir: targetDir,
      baseDir: null,
      prepare: async ({ currentDir }) => {
        await ensureBundle(currentDir);
      },
      measure: (dir) => measureInChild(dir),
    });
    evidence = {
      measured: false,
      verdict: "unknown",
      current: session.current,
    };
  } else {
    try {
      try {
        baseWorktree = await prepareBaseWorktree(targetDir, args.baseRef);
      } catch (err) {
        console.error(`warning: base perf probe failed: ${errorMessage(err)}`);
        baseWorktree = null;
      }
      let session: PerfSessionResult | null = null;
      if (baseWorktree) {
        try {
          session = await runPerfSession({
            currentDir: targetDir,
            baseDir: baseWorktree.dir,
            prepare: async ({ currentDir, baseDir }) => {
              // Build and install both sides before the first timed pass.
              await ensureBundle(currentDir);
              if (baseDir !== null) await ensureBundle(baseDir);
            },
            measure: (dir) => measureInChild(dir),
          });
        } catch (err) {
          console.error(
            `warning: base perf probe failed: ${errorMessage(err)}`,
          );
          session = null;
        }
      }
      if (!session) {
        session = await runPerfSession({
          currentDir: targetDir,
          baseDir: null,
          prepare: async ({ currentDir }) => {
            await ensureBundle(currentDir);
          },
          measure: (dir) => measureInChild(dir),
        });
      }
      evidence = session.baseline
        ? {
          measured: true,
          baseline: session.baseline,
          current: session.current,
          thresholds: PERF_THRESHOLDS,
          notes:
            `median of ${session.rounds} alternating paired rounds; per-round median of ${SAMPLE_RUNS} timed passes after ${WARMUP_RUNS} warm-ups over ${FRAME_COUNT} frames`,
        }
        : {
          measured: false,
          verdict: "unknown",
          current: session.current,
        };
    } finally {
      await baseWorktree?.cleanup().catch(() => undefined);
    }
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
