/**
 * `deno task evidence:live-next` — build the structured workbench data.
 *
 * Produces `artifacts/live-next-evidence.json`, which `preview:r2` embeds into
 * the PR page when the change touches `video-analyzer/live_next/`:
 *
 *   - the current `KERNEL_STATE_GRAPH` + a baseline graph diff;
 *   - a trace replay diff (baseline branch vs this PR) with the input lanes;
 *   - the 1 000+ stream property-based fuzz report (and any minimal
 *     counterexample);
 *   - the kernel invariants and the mounted `ab-eval` metrics when present.
 *
 * The baseline is real code: a detached worktree of `--base-ref` runs the
 * standalone baseline probe over the same frames.  `auto` picks the closest
 * ancestor ref that already ships the assist state machine, so a stacked PR is
 * compared with its actual base instead of `origin/main`.
 */
import { dirname, join, resolve } from "node:path";
import {
  diffReplayResults,
  type KernelReplayResult,
  loadTrace,
  replayFrames,
} from "../video-analyzer/live_next/replay.ts";
import {
  diffKernelStateGraphs,
  KERNEL_STATE_GRAPH,
  type KernelStateGraph,
} from "../video-analyzer/live_next/kernel/graph.ts";
import { runFuzz } from "../video-analyzer/live_next/kernel/fuzz.ts";
import type { FrameObservation } from "../video-analyzer/live_next/kernel/observation.ts";
import {
  activeObservationPins,
  compareObservationFreshness,
} from "../video-analyzer/live_next/observation_freshness.ts";
import {
  createBaselineWorktree,
  detectBaselineRef,
  normaliseProbe,
  runBaselineProbe,
  runCmd,
} from "../verify/live-next-baseline.ts";
import type {
  LiveNextEvidence,
  LiveNextInputPoint,
  LiveNextInvariant,
  LiveNextTraceEvidence,
} from "../verify/live-next-types.ts";
import { checkLiveNextGuardrails } from "../verify/live-next-lint.ts";
import { parseEvidenceComments } from "../verify/proof/evidence.ts";

type Args = {
  baseRef: string;
  out: string;
  streams: number;
  seed: number;
  pr?: number;
  repo?: string;
  headSha?: string;
  noBaseline: boolean;
  noFuzz: boolean;
  traces: string[];
  json: boolean;
};

const DEFAULT_TRACES = [
  "video-analyzer/live_next/fixtures/assist_trace.json",
  "video-analyzer/live_next/fixtures/kernel_observations.json",
];

function parseArgs(argv: string[]): Args {
  const args: Args = {
    baseRef: "auto",
    out: "artifacts/live-next-evidence.json",
    streams: 1200,
    seed: 20261214,
    noBaseline: false,
    noFuzz: false,
    traces: [],
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--base-ref":
        args.baseRef = argv[++i];
        break;
      case "--out":
        args.out = argv[++i];
        break;
      case "--streams":
        args.streams = Math.max(1, Number(argv[++i]) || 1200);
        break;
      case "--seed":
        args.seed = Number(argv[++i]) || 20261214;
        break;
      case "--pr":
        args.pr = Number(argv[++i]);
        break;
      case "--repo":
        args.repo = argv[++i];
        break;
      case "--head-sha":
        args.headSha = argv[++i];
        break;
      case "--trace":
        args.traces.push(argv[++i]);
        break;
      case "--no-baseline":
        args.noBaseline = true;
        break;
      case "--no-fuzz":
        args.noFuzz = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        console.log(`live_next verification workbench

Usage:
  deno task evidence:live-next [options]

Options:
  --base-ref <ref|auto>  Baseline code (default auto = closest ancestor with
                         the assist state machine)
  --out <path>           Output JSON (default artifacts/live-next-evidence.json)
  --streams <n>          Fuzz streams (default 1200; must be >= 1000 in CI)
  --seed <n>             Deterministic fuzz seed
  --pr <number>          Read mounted ab-eval evidence from the PR comments
  --repo <owner/name>    Repository for gh
  --head-sha <sha>       Override the head sha
  --trace <path>         Extra trace file (repeatable)
  --no-baseline          Skip the baseline worktree
  --no-fuzz              Skip the fuzz corpus
  --json                 Print the evidence JSON`);
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  if (args.traces.length === 0) args.traces = [...DEFAULT_TRACES];
  return args;
}

function flag(value: boolean | null): number {
  return value === null ? -1 : value ? 1 : 0;
}

function sampleInput(
  frames: readonly FrameObservation[],
  max = 600,
): LiveNextInputPoint[] {
  const stride = Math.max(1, Math.ceil(frames.length / max));
  const out: LiveNextInputPoint[] = [];
  frames.forEach((frame, index) => {
    if (index % stride !== 0 && index !== frames.length - 1) return;
    const slots = frame.enemy.slots;
    out.push({
      t: frame.t,
      active: frame.screen.active ? 1 : 0,
      scene: frame.screen.scene ??
        (frame.screen.active ? "playfield" : "ended"),
      map: flag(frame.screen.map_open),
      hud: flag(frame.screen.hud),
      menu: flag(frame.screen.menu),
      finish: flag(frame.screen.finish_banner),
      result: flag(frame.screen.result_screen),
      death: flag(frame.death_banner),
      respawn: frame.respawn?.visible === true ? 1 : 0,
      timer: frame.timer?.seconds ?? -1,
      feedRows: frame.feed.rows.length,
      feedCards: frame.feed.cards.length,
      assists: frame.assists.length,
      slots: slots ? slots.map((alive) => alive ? "A" : "D").join("") : "-",
    });
  });
  return out;
}

function modeOf(path: string): LiveNextTraceEvidence["mode"] {
  return /assist_trace|assist/i.test(path) ? "assist" : "observation";
}

function traceEvidence(
  id: string,
  mode: LiveNextTraceEvidence["mode"],
  frames: readonly FrameObservation[],
  current: KernelReplayResult,
  baseline: KernelReplayResult | null,
): LiveNextTraceEvidence {
  const diff = diffReplayResults(baseline, current);
  return {
    id,
    mode,
    frames: current.frames,
    baselineAvailable: baseline !== null,
    identical: diff.identical,
    events: {
      baseline: baseline?.events.length ?? 0,
      current: current.events.length,
    },
    added: diff.eventsAdded,
    removed: diff.eventsRemoved,
    moved: diff.eventsMoved,
    eventsAll: current.events,
    stateDivergences: diff.trackDivergence.length,
    input: sampleInput(frames),
    baselineTrack: baseline?.track ?? [],
    currentTrack: current.track,
    transitions: current.transitions.slice(0, 800),
    timing: current.timing,
    baselineTiming: baseline?.timing ?? null,
  };
}

function aggregateTiming(
  traces: Array<{ frames: number; timing: { ms: number } }>,
): number | null {
  const frames = traces.reduce((sum, trace) => sum + trace.frames, 0);
  const ms = traces.reduce((sum, trace) => sum + trace.timing.ms, 0);
  if (frames === 0 || ms <= 0) return null;
  return Math.round((ms / frames) * 1_000_000) / 1_000_000;
}

function invariant(
  id: string,
  label: string,
  failures: string[],
  detail: string,
): LiveNextInvariant {
  return {
    id,
    label,
    status: failures.length === 0 ? "pass" : "fail",
    detail: failures.length === 0 ? detail : failures.join("; "),
  };
}

async function loadAbEvidence(
  args: Args,
  headSha: string,
): Promise<LiveNextEvidence["ab"]> {
  if (args.pr === undefined) {
    return {
      available: false,
      metrics: {},
      blocks: 0,
      note: "no PR number supplied; ab-eval evidence is not mounted locally",
    };
  }
  const ghArgs = [
    "pr",
    "view",
    String(args.pr),
    "--json",
    "comments,headRefOid",
  ];
  if (args.repo) ghArgs.push("--repo", args.repo);
  const result = await runCmd("gh", ghArgs, Deno.cwd());
  if (!result.ok) {
    return {
      available: false,
      metrics: {},
      blocks: 0,
      note: `gh pr view failed: ${
        (result.stderr || result.stdout).slice(-400)
      }`,
    };
  }
  try {
    const payload = JSON.parse(result.stdout) as {
      comments?: Array<{ id?: number; body?: string }>;
      headRefOid?: string;
    };
    const parsed = parseEvidenceComments(
      (payload.comments ?? []).map((comment) => ({
        id: comment.id,
        body: comment.body ?? "",
      })),
    );
    const ab = parsed.blocks.filter((entry) =>
      entry.block.kind === "ab-eval" &&
      (entry.block.head_sha === headSha ||
        headSha.startsWith(entry.block.head_sha) ||
        entry.block.head_sha.startsWith(headSha))
    );
    if (ab.length === 0) {
      return {
        available: false,
        metrics: {},
        blocks: 0,
        note: "no ab-eval block for this head in the PR comments",
      };
    }
    const latest = ab[ab.length - 1].block;
    return {
      available: true,
      machine: latest.machine,
      headSha: latest.head_sha,
      metrics: latest.metrics,
      blocks: ab.length,
    };
  } catch (error) {
    return {
      available: false,
      metrics: {},
      blocks: 0,
      note: `could not parse PR comments: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  const repo = resolve(Deno.cwd());
  const headSha = args.headSha ??
    (await runCmd("git", ["rev-parse", "HEAD"], repo)).stdout.trim();

  let baseRef: string | null = args.baseRef === "auto" ? null : args.baseRef;
  if (args.baseRef === "auto" && !args.noBaseline) {
    baseRef = await detectBaselineRef(repo);
    console.error(`baseline: auto -> ${baseRef ?? "(none)"}`);
  }

  const traces: Array<{
    mode: LiveNextTraceEvidence["mode"];
    id: string;
    frames: readonly FrameObservation[];
    header: Parameters<typeof compareObservationFreshness>[0];
  }> = [];
  for (const path of args.traces) {
    const loaded = await loadTrace(resolve(path));
    const mode = modeOf(path);
    for (const scenario of loaded.scenarios) {
      traces.push({
        mode,
        id: scenario.id,
        frames: scenario.frames,
        header: loaded.header,
      });
    }
  }
  const activePins = await activeObservationPins(
    join(repo, "video-analyzer", "live_next"),
  );
  const freshnessList = traces.map((trace) =>
    compareObservationFreshness(trace.header, activePins)
  );
  const current = traces.map((trace) =>
    replayFrames(trace.frames, trace.id, { samples: 3 })
  );

  let baselineMap = new Map<string, KernelReplayResult>();
  let baselineGraph: KernelStateGraph | null = null;
  if (baseRef && !args.noBaseline) {
    let worktree: Awaited<ReturnType<typeof createBaselineWorktree>> | null =
      null;
    try {
      worktree = await createBaselineWorktree(repo, baseRef);
      const probe = await runBaselineProbe(
        repo,
        worktree.dir,
        traces.map((trace, index) => ({
          id: current[index].trace,
          frames: trace.frames,
        })),
      );
      baselineGraph = (probe.graph as KernelStateGraph | null) ?? null;
      baselineMap = new Map(
        probe.scenarios.map((scenario) => [
          scenario.trace,
          normaliseProbe(scenario),
        ]),
      );
    } catch (error) {
      console.error(
        `warning: baseline probe failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      baseRef = null;
    } finally {
      await worktree?.cleanup();
    }
  }

  const traceList = traces.map((trace, index) =>
    traceEvidence(
      trace.id,
      trace.mode,
      trace.frames,
      current[index],
      baselineMap.get(current[index].trace) ?? null,
    )
  );

  const fuzz = args.noFuzz
    ? {
      version: 1 as const,
      seed: args.seed,
      streams: 0,
      frames: 0,
      passed: 0,
      failed: 0,
      categories: {} as never,
      invariants: [],
      failures: [],
      timing: { ms: 0, msPerFrame: 0, framesPerSecond: 0 },
    }
    : runFuzz({
      seed: args.seed,
      streams: args.streams,
      framesPerStream: 120,
      shrink: true,
      now: () => performance.now(),
    });

  const lintFindings = await checkLiveNextGuardrails(repo);
  const boundaryFailures = lintFindings
    .filter((finding) =>
      finding.severity === "error" &&
      (finding.ruleId === "LIVE-KERNEL-BOUNDARY" ||
        finding.ruleId === "LIVE-ASSIST-TICK" ||
        finding.ruleId === "LIVE-ASSIST-CLOCK")
    )
    .map((finding) => `${finding.ruleId} ${finding.file}:${finding.line}`);

  // Determinism: the same frames twice must produce byte-identical events.
  const first = traces[0];
  const deterministicFailures: string[] = [];
  if (first) {
    const a = replayFrames(first.frames, first.id, { samples: 1 });
    const b = replayFrames(first.frames, first.id, { samples: 1 });
    if (JSON.stringify(a.events) !== JSON.stringify(b.events)) {
      deterministicFailures.push(`events differ for ${first.id}`);
    }
    if (JSON.stringify(a.transitions) !== JSON.stringify(b.transitions)) {
      deterministicFailures.push(`transitions differ for ${first.id}`);
    }
  }

  const conservationFailures: string[] = [];
  const monotonicFailures: string[] = [];
  for (const [index, trace] of traceList.entries()) {
    const result = current[index];
    const assists = result.events.filter((event) =>
      event.type === "assist"
    ).length;
    const deaths =
      result.events.filter((event) => event.type === "enemy_death").length;
    if (assists > deaths) {
      conservationFailures.push(
        `${trace.id}: ${assists} assists > ${deaths} deaths`,
      );
    }
    if (result.final.assist_pending > 0) {
      conservationFailures.push(
        `${trace.id}: ${result.final.assist_pending} pending`,
      );
    }
    let emittedAt = -Infinity;
    for (const event of result.events) {
      if (event.emittedAt < emittedAt - 1e-9) {
        monotonicFailures.push(
          `${trace.id}: ${event.type} emittedAt regressed`,
        );
        break;
      }
      emittedAt = event.emittedAt;
    }
  }

  const staleFreshness = freshnessList.filter((entry) =>
    entry.status === "stale"
  );
  const observationStatus = staleFreshness.length > 0
    ? "stale"
    : freshnessList.some((entry) => entry.status === "fresh")
    ? "fresh"
    : "unpinned";
  const recordedSample = freshnessList.find((entry) => entry.recorded)
    ?.recorded ?? null;
  const freshnessReasons = [
    ...new Set(
      (staleFreshness.length > 0 ? staleFreshness : freshnessList)
        .flatMap((entry) => entry.reasons),
    ),
  ];

  const invariants: LiveNextInvariant[] = [
    invariant(
      "KERNEL-OBSERVATION-FRESHNESS",
      "Recorded observations match the active model + sensor fingerprint",
      staleFreshness.flatMap((entry) => entry.reasons),
      `status=${observationStatus}`,
    ),
    invariant(
      "KERNEL-BOUNDARY",
      "Pure kernel boundary (no IO / ONNX / OCR / DOM / clock)",
      boundaryFailures,
      "live-next-lint: kernel boundary + assist tick + clock rules clean",
    ),
    invariant(
      "KERNEL-DETERMINISTIC",
      "Same observation stream -> byte-identical events and transitions",
      deterministicFailures,
      `replayed ${first?.id ?? "n/a"} twice`,
    ),
    invariant(
      "KERNEL-CONSERVATION",
      "Every assist spends one enemy death; no pending marker is stranded",
      conservationFailures,
      `${traceList.length} trace(s) conserved`,
    ),
    invariant(
      "KERNEL-EVENT-MONOTONIC",
      "Events are emitted in monotonic tick order",
      monotonicFailures,
      `${
        traceList.reduce((sum, trace) => sum + trace.events.current, 0)
      } event(s)`,
    ),
    invariant(
      "KERNEL-FUZZ",
      "1,000+ adversarial streams: no NaN, no deadlock, no duplicate badge",
      fuzz.failed > 0 ? [`${fuzz.failed} stream(s) failed`] : [],
      `${fuzz.passed}/${fuzz.streams} streams · ${fuzz.frames} frames`,
    ),
    invariant(
      "KERNEL-STATE-GRAPH",
      "State chart is generated from the machine constants",
      KERNEL_STATE_GRAPH.edges.length === 0 ? ["state graph has no edges"] : [],
      `${KERNEL_STATE_GRAPH.nodes.length} nodes · ${KERNEL_STATE_GRAPH.edges.length} edges`,
    ),
  ];

  const graphDiff = diffKernelStateGraphs(
    baselineGraph,
    KERNEL_STATE_GRAPH,
  );
  const currentMs = aggregateTiming(current);
  const baselineMs = baselineGraph
    ? aggregateTiming(
      current
        .map((result) => ({
          frames: result.frames,
          timing: baselineMap.get(result.trace)?.timing ?? { ms: 0 },
        }))
        .filter((entry) => entry.timing.ms > 0) as Array<{
          frames: number;
          timing: { ms: number };
        }>,
    )
    : null;
  const msPerFrame = currentMs ?? 0;

  const evidence: LiveNextEvidence = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    headSha,
    baseRef: args.noBaseline ? null : baseRef,
    baselineAvailable: baselineGraph !== null,
    observation: {
      status: observationStatus,
      recordedModelSha256: recordedSample?.modelSha256 ?? null,
      activeModelSha256: activePins.modelSha256,
      recordedSensorFingerprint: recordedSample?.sensorFingerprint ?? null,
      activeSensorFingerprint: activePins.sensorFingerprint,
      reasons: freshnessReasons,
    },
    kernel: {
      version: 1,
      traces: traceList.length,
      frames: traceList.reduce((sum, trace) => sum + trace.frames, 0),
      msPerFrame,
      framesPerSecond: msPerFrame > 0
        ? Math.round((1000 / msPerFrame) * 100) / 100
        : 0,
      baselineMsPerFrame: baselineMs ?? undefined,
      baselineFramesPerSecond: baselineMs && baselineMs > 0
        ? Math.round((1000 / baselineMs) * 100) / 100
        : undefined,
      speedup: baselineMs && msPerFrame > 0
        ? Math.round((baselineMs / msPerFrame) * 100) / 100
        : undefined,
    },
    stateGraph: {
      current: KERNEL_STATE_GRAPH,
      baseline: baselineGraph,
      diff: graphDiff,
    },
    traces: traceList,
    fuzz,
    invariants,
    ab: await loadAbEvidence(args, headSha),
  };

  const out = resolve(args.out);
  await Deno.mkdir(dirname(out), { recursive: true });
  await Deno.writeTextFile(out, JSON.stringify(evidence, null, 2) + "\n");
  if (args.json) {
    console.log(JSON.stringify(evidence, null, 2));
  } else {
    console.log("=== live_next verification workbench ===");
    console.log(
      `kernel:   ${evidence.kernel.msPerFrame.toFixed(4)} ms/frame · ${
        evidence.kernel.framesPerSecond.toFixed(0)
      } frames/s over ${evidence.kernel.frames} frames`,
    );
    console.log(
      `graph:    ${graphDiff.summary.added} added · ${graphDiff.summary.removed} removed · ${graphDiff.summary.changed} changed · ${graphDiff.summary.unchanged} unchanged`,
    );
    console.log(
      `traces:   ${
        traceList.filter((trace) => trace.identical).length
      }/${traceList.length} identical to baseline`,
    );
    console.log(
      `fuzz:     ${fuzz.passed}/${fuzz.streams} streams · ${fuzz.failed} failure(s)`,
    );
    console.log(
      `observations: ${observationStatus}${
        observationStatus === "unpinned"
          ? " (hand-written fixtures have no header)"
          : ""
      }`,
    );
    for (const item of invariants) {
      console.log(`  [${item.status.toUpperCase()}] ${item.id} ${item.detail}`);
    }
    console.log(
      `ab-eval:  ${evidence.ab.available ? "mounted" : evidence.ab.note}`,
    );
    console.log(`Wrote ${out}`);
  }
  if (fuzz.failed > 0 || invariants.some((item) => item.status === "fail")) {
    Deno.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
