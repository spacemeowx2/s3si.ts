/**
 * Shared vocabulary for the `live_next` verification workbench.
 *
 * The evidence producer (`scripts/live-next-evidence.ts`) and the R2 renderer
 * (`verify/review-page.ts`) import these types from one place, so a panel can
 * never read a field the producer did not write.
 */
import type {
  KernelEvent,
  KernelEventMove,
  KernelReplayTiming,
  KernelTrackPoint,
  KernelTransition,
} from "../video-analyzer/live_next/replay.ts";
import type {
  KernelGraphDiff,
  KernelStateGraph,
} from "../video-analyzer/live_next/kernel/graph.ts";
import type { FuzzReport } from "../video-analyzer/live_next/kernel/fuzz.ts";

/** One sampled sensor frame for the input lane of the replay timeline. */
export type LiveNextInputPoint = {
  t: number;
  /** 1 = active, 0 = inactive. */
  active: number;
  scene: "playfield" | "hidden" | "ended";
  /** Tri-state flags: 1 true, 0 false, -1 unknown. */
  map: number;
  hud: number;
  menu: number;
  finish: number;
  result: number;
  death: number;
  respawn: number;
  /** Countdown seconds, or -1. */
  timer: number;
  feedRows: number;
  feedCards: number;
  assists: number;
  /** `A`/`D` per enemy slot, or `-` when unreadable. */
  slots: string;
};

export type LiveNextTraceMode = "assist" | "observation";

export type LiveNextTraceEvidence = {
  id: string;
  mode: LiveNextTraceMode;
  frames: number;
  baselineAvailable: boolean;
  identical: boolean;
  events: { baseline: number; current: number };
  added: KernelEvent[];
  removed: KernelEvent[];
  moved: KernelEventMove[];
  /** Every event the PR kernel emitted (for the common ticks). */
  eventsAll: KernelEvent[];
  stateDivergences: number;
  input: LiveNextInputPoint[];
  baselineTrack: KernelTrackPoint[];
  currentTrack: KernelTrackPoint[];
  transitions: KernelTransition[];
  timing: KernelReplayTiming;
  baselineTiming: KernelReplayTiming | null;
};

export type LiveNextInvariant = {
  id: string;
  label: string;
  status: "pass" | "fail";
  detail: string;
};

export type LiveNextAbEvidence = {
  available: boolean;
  machine?: string;
  headSha?: string;
  metrics: Record<string, string | number>;
  blocks: number;
  note?: string;
};

export type LiveNextEvidence = {
  schemaVersion: 1;
  generatedAt: string;
  headSha?: string;
  baseRef: string | null;
  baselineAvailable: boolean;
  /** Observation-stream freshness (model + sensor pins). */
  observation: {
    status: "fresh" | "stale" | "unpinned";
    recordedModelSha256: string | null;
    activeModelSha256: string | null;
    recordedSensorFingerprint: string | null;
    activeSensorFingerprint: string;
    reasons: string[];
  };
  kernel: {
    version: 1;
    traces: number;
    frames: number;
    msPerFrame: number;
    framesPerSecond: number;
    baselineMsPerFrame?: number;
    baselineFramesPerSecond?: number;
    speedup?: number;
  };
  stateGraph: {
    current: KernelStateGraph;
    baseline: KernelStateGraph | null;
    diff: KernelGraphDiff;
  };
  traces: LiveNextTraceEvidence[];
  fuzz: FuzzReport;
  invariants: LiveNextInvariant[];
  ab: LiveNextAbEvidence;
};

/** True when a changed path belongs to the recognition pipeline. */
export function isLiveNextPath(path: string): boolean {
  const norm = path.replaceAll("\\", "/");
  return norm.startsWith("video-analyzer/live_next/");
}
