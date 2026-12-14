/**
 * `deno task replay:kernel` — replay a `FrameObservation` stream offline.
 *
 *   deno task replay:kernel --input fixtures/assist_trace.json
 *   deno task replay:kernel --input artifacts/obs.jsonl.gz
 *   deno task replay:kernel --input fixtures/assist_trace.json \
 *     --baseline-ref origin/main --json
 *
 * The last form creates a throwaway worktree of the ref, runs the standalone
 * baseline probe in it, and returns a structured `KernelReplayDiff` per
 * scenario (events added/removed/moved, state-track divergence, real ms/frame).
 * No model, no GPU, no video: the same frames drive both sides.
 */
import { dirname, resolve } from "node:path";
import {
  diffReplayResults,
  formatReplayDiff,
  type KernelReplayResult,
  loadTrace,
  replayFrames,
} from "./replay.ts";
import {
  createBaselineWorktree,
  detectBaselineRef,
  loadBaselineFile,
  normaliseProbe,
  runBaselineProbe,
} from "../../verify/live-next-baseline.ts";

interface Args {
  inputs: string[];
  baseline?: string;
  baselineRef?: string;
  out?: string;
  json: boolean;
  samples: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { inputs: [], json: false, samples: 3 };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--input":
      case "-i":
        args.inputs.push(argv[++i]);
        break;
      case "--baseline":
        args.baseline = argv[++i];
        break;
      case "--baseline-ref":
        args.baselineRef = argv[++i];
        break;
      case "--out":
        args.out = argv[++i];
        break;
      case "--samples":
        args.samples = Math.max(1, Number(argv[++i]) || 3);
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        console.log(`Kernel replay

Usage:
  deno task replay:kernel --input <trace.json|stream.jsonl[.gz]> [options]

Options:
  --input <path>        Trace/scenario/JSONL file (repeatable)
  --baseline <path>     Baseline replay JSON (result or {scenarios})
  --baseline-ref <ref>  Replay the same frames in a worktree of <ref>
  --out <path>          Write the structured result JSON
  --samples <n>         Timed runs per scenario (default 3, median)
  --json                Print the structured result
  --help                This help`);
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  if (args.inputs.length === 0) {
    args.inputs = [
      "video-analyzer/live_next/fixtures/assist_trace.json",
      "video-analyzer/live_next/fixtures/kernel_observations.json",
    ];
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  const repo = resolve(Deno.cwd());
  const loaded = [];
  for (const input of args.inputs) {
    const trace = await loadTrace(resolve(input));
    for (const scenario of trace.scenarios) {
      loaded.push(scenario);
    }
  }

  const current: KernelReplayResult[] = loaded.map((scenario) =>
    replayFrames(scenario.frames, scenario.id, { samples: args.samples })
  );

  let baselineRef = args.baselineRef;
  if (baselineRef === "auto") {
    baselineRef = (await detectBaselineRef(repo)) ?? undefined;
    if (baselineRef) console.error(`baseline: auto -> ${baselineRef}`);
  }
  let baselineMap = new Map<string, KernelReplayResult>();
  let baselineGraph: unknown = null;
  if (baselineRef) {
    const worktree = await createBaselineWorktree(repo, baselineRef);
    try {
      const parsed = await runBaselineProbe(
        repo,
        worktree.dir,
        loaded.map((scenario, index) => ({
          id: current[index].trace,
          frames: scenario.frames,
        })),
      );
      baselineGraph = parsed.graph ?? null;
      baselineMap = new Map(
        parsed.scenarios.map((scenario) => [
          scenario.trace,
          normaliseProbe(scenario),
        ]),
      );
    } finally {
      await worktree.cleanup();
    }
  } else if (args.baseline) {
    baselineMap = await loadBaselineFile(args.baseline);
  }

  const scenarios = current.map((result) => {
    const baseline = baselineMap.get(result.trace) ?? null;
    return {
      id: result.trace,
      current: result,
      baseline,
      diff: diffReplayResults(baseline, result),
    };
  });
  const payload = {
    schemaVersion: 1,
    baselineRef: baselineRef ?? null,
    baselineFile: args.baseline ?? null,
    graph: baselineGraph,
    scenarios,
  };

  if (args.out) {
    const out = resolve(args.out);
    await Deno.mkdir(dirname(out), { recursive: true });
    await Deno.writeTextFile(out, JSON.stringify(payload, null, 2) + "\n");
  }
  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const scenario of scenarios) {
      console.log(formatReplayDiff(scenario.diff));
      console.log("");
    }
  }
}

if (import.meta.main) {
  await main();
}
