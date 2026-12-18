/**
 * `deno task replay:golden` — replay recorded golden observation streams.
 *
 * The observation directory is resolved in TypeScript rather than through a
 * shell glob in `deno.json`: on a host without the external SSD the glob would
 * remain a literal `*.jsonl` and fail inside `kernel_replay.ts`. Instead this
 * driver probes `S3SI_GOLDEN_OBS_DIR` (default
 * `/Volumes/SSD/s3si-golden-observations`), prints an explicit DEGRADED notice
 * and falls back to the checked-in kernel fixtures when the directory is
 * missing or empty.
 */
import { join, resolve } from "node:path";

export const DEFAULT_GOLDEN_OBS_DIR = "/Volumes/SSD/s3si-golden-observations";

/** Exit code used when replay degrades to checked-in fixtures. */
export const DEGRADED_EXIT_CODE = 0;

export type GoldenObservationProbeStatus =
  | "ready"
  | "missing-dir"
  | "no-streams";

export interface GoldenObservationProbe {
  dir: string;
  status: GoldenObservationProbeStatus;
  streams: string[];
  notice: string | null;
}

function degradedNotice(
  dir: string,
  status: Exclude<GoldenObservationProbeStatus, "ready">,
  detail?: string,
): string {
  const reason = status === "missing-dir"
    ? detail ?? `golden observation directory not found: ${dir}`
    : `no *.jsonl streams in ${dir}`;
  return [
    `replay:golden: DEGRADED — ${reason}`,
    "  hint: set S3SI_GOLDEN_OBS_DIR to a directory containing recorded *.jsonl streams.",
    `  fallback: replaying checked-in kernel fixtures with --strict-freshness (degraded exit code ${DEGRADED_EXIT_CODE}).`,
  ].join("\n");
}

export function goldenObservationsDir(
  obsDir = Deno.env.get("S3SI_GOLDEN_OBS_DIR"),
  cwd = Deno.cwd(),
): string {
  const raw = obsDir?.trim() || DEFAULT_GOLDEN_OBS_DIR;
  return resolve(cwd, raw);
}

/** Probe the observation directory without shell glob expansion. */
export async function probeGoldenObservations(
  obsDir?: string,
): Promise<GoldenObservationProbe> {
  const dir = goldenObservationsDir(obsDir);
  let isDirectory = false;
  let statDetail: string | undefined;
  try {
    const stat = await Deno.stat(dir);
    isDirectory = stat.isDirectory;
    if (!isDirectory) {
      statDetail = `golden observation path is not a directory: ${dir}`;
    }
  } catch {
    // missing directory: handled as an explicit degraded mode below
  }
  if (!isDirectory) {
    const status = "missing-dir" as const;
    return {
      dir,
      status,
      streams: [],
      notice: degradedNotice(dir, status, statDetail),
    };
  }

  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && entry.name.endsWith(".jsonl")) {
      names.push(entry.name);
    }
  }
  names.sort();
  const streams = names.map((name) => join(dir, name));
  if (streams.length === 0) {
    const status = "no-streams" as const;
    return {
      dir,
      status,
      streams,
      notice: degradedNotice(dir, status),
    };
  }
  return { dir, status: "ready", streams, notice: null };
}

/** Build the kernel replay CLI arguments (strict freshness always on). */
export function buildKernelReplayArgs(streams: readonly string[]): string[] {
  const args: string[] = [];
  for (const stream of streams) args.push("--input", stream);
  args.push("--strict-freshness");
  return args;
}

export interface RunReplayGoldenOptions {
  obsDir?: string;
  stderr?: (line: string) => void;
  /** Test seam: replace the kernel_replay.ts subprocess. */
  runKernel?: (args: string[]) => Promise<number>;
}

const HERE = import.meta.dirname ?? resolve(".");

async function defaultRunKernel(args: string[]): Promise<number> {
  const root = resolve(HERE, "..", "..");
  const kernel = join(HERE, "kernel_replay.ts");
  const res = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", kernel, ...args],
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  return res.code;
}

export async function runReplayGolden(
  opts: RunReplayGoldenOptions = {},
): Promise<{ code: number; probe: GoldenObservationProbe }> {
  const probe = await probeGoldenObservations(opts.obsDir);
  if (probe.notice) (opts.stderr ?? console.error)(probe.notice);
  const runKernel = opts.runKernel ?? defaultRunKernel;
  const code = await runKernel(buildKernelReplayArgs(probe.streams));
  return { code, probe };
}

function printHelp(): void {
  console.log(`Golden observation kernel replay

Usage:
  deno task replay:golden [--obs-dir <path>]

Options:
  --obs-dir <path>   Observation directory (default: S3SI_GOLDEN_OBS_DIR or
                     ${DEFAULT_GOLDEN_OBS_DIR})
  --help             This help

Replays every *.jsonl stream with --strict-freshness. Missing directory or no
matching streams prints a DEGRADED notice and falls back to checked-in fixtures.`);
}

async function main(): Promise<void> {
  let obsDir: string | undefined;
  for (let i = 0; i < Deno.args.length; i++) {
    const arg = Deno.args[i];
    if (arg === "--help" || arg === "-h") {
      printHelp();
      return;
    }
    if (arg === "--obs-dir") {
      obsDir = Deno.args[++i];
      if (!obsDir) throw new Error("--obs-dir requires a path");
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  const { code, probe } = await runReplayGolden({ obsDir });
  if (code !== 0) {
    Deno.exitCode = code;
  } else if (probe.status !== "ready") {
    Deno.exitCode = DEGRADED_EXIT_CODE;
  }
}

if (import.meta.main) await main();
