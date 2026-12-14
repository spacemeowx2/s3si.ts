/**
 * Offline `FrameObservation` replay and baseline diff.
 *
 * `deno task replay:kernel` is the CLI; this module is the pure(ish) engine it
 * shares with the fuzz gate and the R2 evidence builder.  It lives outside
 * `kernel/` because it reads files and measures wall-clock throughput, neither
 * of which the kernel may do.
 *
 * A replay result is deliberately small and JSON-stable: counters, normalised
 * events, compressed state track and real timing.  `diffReplayResults()`
 * aligns baseline/current events by `(type, key, nearest t)` so a moved event is
 * reported as a time offset instead of "one event removed + one added".
 */

import {
  type KernelEvent,
  type KernelState,
  type KernelTransition,
  MatchKernel,
  type MatchKernelOptions,
} from "./kernel/kernel.ts";
export type { KernelEvent, KernelTransition } from "./kernel/kernel.ts";
import {
  type AssistDetectionObservation,
  decodeFrameObservation,
  decodeObservationHeader,
  type FrameObservation,
  isFrameObservation,
  isObservationHeader,
  OBSERVATION_KIND,
  OBSERVATION_VERSION,
  type ObservationHeader,
} from "./kernel/observation.ts";
import { isGzip } from "./observation_record.ts";
/** One run-length encoded trace frame (shared by both fixture formats). */
export type TraceFrame = {
  t: number;
  repeat?: number;
  scene?: "playfield" | "hidden" | "ended";
  active?: boolean;
  slots?: boolean[];
  /** `[x, y, score]` assist detections. */
  det?: number[][];
  cards?: Array<{ y: number; fingerprint: number[] }>;
  rows?: Array<{
    marker?: string | null;
    victim?: string | null;
    key?: string | null;
    confidence?: number;
    y?: number;
  }>;
  hud?: boolean | null;
  map_open?: boolean | null;
  menu?: boolean | null;
  finish_banner?: boolean | null;
  result_screen?: boolean | null;
  timer?: { visible: boolean; seconds: number | null } | null;
  death_banner?: boolean | null;
  respawn?: { visible: boolean; seconds: number | null } | null;
  objective?: FrameObservation["objective"];
  special?: FrameObservation["special"];
  assist_evaluated?: boolean;
};

export type TraceScenario = {
  id: string;
  description?: string;
  source?: string;
  expect?: Record<string, number>;
  frames: TraceFrame[];
};

export type TraceFile = {
  version: number;
  kind?: string;
  description?: string;
  frame_seconds?: number;
  drain_seconds?: number;
  marker_frame?: { width: number; height: number };
  scenarios: TraceScenario[];
};

export type LoadedTrace = {
  path: string;
  label: string;
  /** Header from a pinned JSONL recording; null for hand-written fixtures. */
  header: ObservationHeader | null;
  /** One entry per scenario (JSONL is a single scenario). */
  scenarios: Array<{
    id: string;
    description?: string;
    frames: FrameObservation[];
  }>;
};

const DEFAULT_DT = 0.2;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Detect gzip by magic, not by extension (a renamed file still loads). */
export async function readTraceText(path: string): Promise<string> {
  const bytes = await Deno.readFile(path);
  if (!isGzip(bytes)) return new TextDecoder().decode(bytes);
  const stream = new Blob([bytes]).stream().pipeThrough(
    new DecompressionStream("gzip"),
  );
  return await new Response(stream).text();
}

/**
 * Expand a scenario into one `FrameObservation` per recorded frame.
 *
 * `slots` is sticky, exactly like the production enemy-icon reader: a frame that
 * does not read the top strip keeps the last reading.  `scene`, when present,
 * is authoritative (it is the pipeline's own classification); otherwise the
 * screen flags derive it.
 */
export function expandScenario(
  scenario: TraceScenario,
  trace: Pick<TraceFile, "frame_seconds" | "marker_frame">,
): FrameObservation[] {
  const dt = trace.frame_seconds ?? DEFAULT_DT;
  const width = trace.marker_frame?.width ?? 640;
  const height = trace.marker_frame?.height ?? 360;
  const out: FrameObservation[] = [];
  let slots: boolean[] | null = null;
  let frame = 0;
  for (const entry of scenario.frames) {
    const repeat = Math.max(1, Math.floor(entry.repeat ?? 1));
    for (let i = 0; i < repeat; i++) {
      if (entry.slots) slots = entry.slots.slice(0, 4);
      const t = Math.round((entry.t + i * dt) * 1e6) / 1e6;
      const scene = entry.scene ?? inferScene(entry);
      const detections: AssistDetectionObservation[] = (entry.det ?? []).map(
        ([x, y, score]) => ({
          label: "assist" as const,
          score,
          x,
          y,
          w: 0.05,
          h: 0.09,
        }),
      );
      out.push({
        v: OBSERVATION_VERSION,
        kind: OBSERVATION_KIND,
        frame: frame++,
        t,
        screen: {
          active: entry.active ?? scene !== "ended",
          scene,
          map_open: entry.map_open ?? null,
          hud: entry.hud ?? null,
          menu: entry.menu ?? null,
          finish_banner: entry.finish_banner ?? null,
          result_screen: entry.result_screen ?? null,
        },
        timer: entry.timer ?? null,
        death_banner: entry.death_banner ?? null,
        respawn: entry.respawn ?? null,
        feed: {
          observed: true,
          cards: entry.cards ?? [],
          rows: entry.rows ?? [],
          events: [],
        },
        assists: detections,
        assistEvaluated: entry.assist_evaluated ??
          (scene === "playfield" && detections.length > 0),
        markers: { width, height },
        enemy: { slots: slots ? slots.slice() : null, count: null },
        objective: entry.objective ?? null,
        special: entry.special ?? null,
      });
    }
  }
  return out;
}

function inferScene(entry: TraceFrame): "playfield" | "hidden" | "ended" {
  if (entry.active === false) return "ended";
  if (entry.menu === true || entry.result_screen === true) return "ended";
  if (entry.map_open === true) return "hidden";
  return "playfield";
}

/** Parse a fixture from `video-analyzer/live_next/fixtures/`. */
export function parseTraceFile(text: string): TraceFile {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || !Array.isArray(value.scenarios)) {
    throw new Error("trace JSON must be an object with a scenarios array");
  }
  const version = typeof value.version === "number" ? value.version : 0;
  if (version !== 1) {
    throw new Error(`unsupported trace version ${JSON.stringify(version)}`);
  }
  return value as unknown as TraceFile;
}

/** Load a JSON trace fixture or a JSONL/JSONL.gz observation stream. */
export async function loadTrace(path: string): Promise<LoadedTrace> {
  const name = path.split(/[\\/]/).pop() ?? path;
  if (/\.jsonl(\.gz)?$/i.test(name)) {
    const text = await readTraceText(path);
    const frames: FrameObservation[] = [];
    let header: ObservationHeader | null = null;
    for (const [index, line] of text.split("\n").entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const value: unknown = JSON.parse(trimmed);
        if (isObservationHeader(value)) {
          if (header) {
            throw new Error("more than one ObservationHeader in the stream");
          }
          header = decodeObservationHeader(trimmed);
          continue;
        }
        if (!isFrameObservation(value)) {
          throw new Error("not a FrameObservation");
        }
        frames.push(decodeFrameObservation(trimmed));
      } catch (error) {
        throw new Error(
          `${name}:${index + 1}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return {
      path,
      label: name,
      header,
      scenarios: [{ id: name, frames }],
    };
  }
  const trace = parseTraceFile(await readTraceText(path));
  return {
    path,
    label: name,
    header: null,
    scenarios: trace.scenarios.map((scenario) => ({
      id: scenario.id,
      description: scenario.description ?? scenario.source,
      frames: expandScenario(scenario, trace),
    })),
  };
}

/** One compressed state sample per (strided) frame. */
export type KernelTrackPoint = {
  t: number;
  screen: string;
  scene: string;
  playfield: number;
  session: boolean;
};

export type KernelReplayTiming = {
  ms: number;
  msPerFrame: number;
  framesPerSecond: number;
};

export type KernelReplayResult = {
  version: 1;
  trace: string;
  kind: "trace";
  frames: number;
  events: KernelEvent[];
  transitions: KernelTransition[];
  track: KernelTrackPoint[];
  final: KernelState;
  counters: {
    sessions: number;
    kills: number;
    deaths: number;
    assists: number;
    enemy_deaths: number;
  };
  timing: KernelReplayTiming;
};

export type ReplayOptions = MatchKernelOptions & {
  /** Keep at most this many state-track points (default 2 000). */
  maxTrackPoints?: number;
  /** Number of timed runs; the median is reported. Default 3. */
  samples?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/**
 * Replay one scenario through a fresh kernel.
 *
 * The state track is strided evenly so a 100 000-frame recording still produces
 * a small evidence JSON; the final frame is always included.
 */
export function replayFrames(
  frames: readonly FrameObservation[],
  traceName: string,
  options: ReplayOptions = {},
): KernelReplayResult {
  const samples = Math.max(1, options.samples ?? 3);
  const now = options.now ?? (() => performance.now());
  const maxTrack = Math.max(2, options.maxTrackPoints ?? 2000);
  const runs: number[] = [];
  let events: KernelEvent[] = [];
  let transitions: KernelTransition[] = [];
  let final: KernelState | null = null;

  for (let run = 0; run < samples; run++) {
    const kernel = new MatchKernel(options);
    events = [];
    transitions = [];
    const started = now();
    for (const observation of frames) {
      const result = kernel.step(observation);
      if (result.events.length) events.push(...result.events);
      if (result.transitions.length) transitions.push(...result.transitions);
    }
    const finished = kernel.finish();
    if (finished.events.length) events.push(...finished.events);
    runs.push(now() - started);
    final = finished.state;
  }
  const ms = Math.round(median(runs) * 1000) / 1000;
  const frameCount = Math.max(1, frames.length);
  const stride = Math.max(1, Math.ceil(frames.length / maxTrack));

  // Re-run once without timing pressure to build the track (cheap, and keeps
  // the timed loop allocation-free).
  const kernel = new MatchKernel(options);
  const track: KernelTrackPoint[] = [];
  for (let i = 0; i < frames.length; i++) {
    const result = kernel.step(frames[i]);
    if (i % stride === 0 || i === frames.length - 1) {
      track.push(trackPoint(result.state));
    }
  }
  const tail = kernel.finish();
  final = tail.state;

  return {
    version: 1,
    trace: traceName,
    kind: "trace",
    frames: frames.length,
    events,
    transitions,
    track,
    final: final ?? kernel.state,
    counters: {
      sessions: final?.sessions ?? 0,
      kills: final?.kills ?? 0,
      deaths: final?.deaths ?? 0,
      assists: final?.assists ?? 0,
      enemy_deaths: final?.enemy_deaths ?? 0,
    },
    timing: {
      ms,
      msPerFrame: Math.round((ms / frameCount) * 1_000_000) / 1_000_000,
      framesPerSecond: ms > 0
        ? Math.round((frameCount / ms) * 1000 * 100) / 100
        : 0,
    },
  };
}

function trackPoint(state: KernelState): KernelTrackPoint {
  return {
    t: Number(state.t.toFixed(6)),
    screen: state.screen,
    scene: state.scene,
    playfield: Number(state.playfield.toFixed(6)),
    session: state.session_open,
  };
}

export type KernelEventMove = {
  type: KernelEvent["type"];
  key: string;
  baselineT: number;
  currentT: number;
  deltaMs: number;
  emittedDeltaMs: number;
};

export type KernelStateDivergence = {
  index: number;
  t: number;
  baseline: KernelTrackPoint | null;
  current: KernelTrackPoint | null;
};

export type KernelReplayDiff = {
  version: 1;
  trace: string;
  baseline: KernelReplayResult | null;
  current: KernelReplayResult;
  identical: boolean;
  eventsAdded: KernelEvent[];
  eventsRemoved: KernelEvent[];
  eventsMoved: KernelEventMove[];
  trackDivergence: KernelStateDivergence[];
  counters: {
    baseline: KernelReplayResult["counters"];
    current: KernelReplayResult["counters"];
  };
  timing: {
    baseline: KernelReplayTiming | null;
    current: KernelReplayTiming;
  };
};

function alignEvents(
  baseline: readonly KernelEvent[],
  current: readonly KernelEvent[],
): {
  added: KernelEvent[];
  removed: KernelEvent[];
  moved: KernelEventMove[];
} {
  const remaining = baseline.map((event, index) => ({
    event,
    index,
    used: false,
  }));
  const added: KernelEvent[] = [];
  const moved: KernelEventMove[] = [];
  for (const event of current) {
    let best = -1;
    let bestDelta = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      if (candidate.used) continue;
      if (
        candidate.event.type !== event.type ||
        candidate.event.key !== event.key
      ) continue;
      const delta = Math.abs(candidate.event.t - event.t);
      if (delta < bestDelta) {
        best = i;
        bestDelta = delta;
      }
    }
    if (best < 0) {
      added.push(event);
      continue;
    }
    const match = remaining[best];
    match.used = true;
    const deltaMs = Math.round((event.t - match.event.t) * 1e6) / 1e3;
    const emittedDeltaMs = Math.round(
      (event.emittedAt - match.event.emittedAt) * 1e6,
    ) / 1e3;
    if (deltaMs !== 0 || emittedDeltaMs !== 0) {
      moved.push({
        type: event.type,
        key: event.key,
        baselineT: match.event.t,
        currentT: event.t,
        deltaMs,
        emittedDeltaMs,
      });
    }
  }
  const removed = remaining.filter((entry) => !entry.used).map((entry) =>
    entry.event
  );
  return { added, removed, moved };
}

/** Compare baseline vs current over the same observation stream. */
export function diffReplayResults(
  baseline: KernelReplayResult | null,
  current: KernelReplayResult,
): KernelReplayDiff {
  if (!baseline) {
    return {
      version: 1,
      trace: current.trace,
      baseline: null,
      current,
      identical: false,
      eventsAdded: [],
      eventsRemoved: [],
      eventsMoved: [],
      trackDivergence: [],
      counters: { baseline: current.counters, current: current.counters },
      timing: { baseline: null, current: current.timing },
    };
  }
  const aligned = alignEvents(baseline.events, current.events);
  const trackDivergence: KernelStateDivergence[] = [];
  // A baseline probe from a branch without `kernel/` returns no track; an
  // empty array would otherwise read as "every frame diverged".
  const count = baseline.track.length === 0 || current.track.length === 0
    ? 0
    : Math.max(baseline.track.length, current.track.length);
  for (let i = 0; i < count; i++) {
    const before = baseline.track[i] ?? null;
    const after = current.track[i] ?? null;
    if (
      before && after && before.screen === after.screen &&
      before.scene === after.scene &&
      Math.abs(before.playfield - after.playfield) <= 0.001 &&
      before.session === after.session
    ) {
      continue;
    }
    if (!before && !after) continue;
    trackDivergence.push({
      index: i,
      t: after?.t ?? before?.t ?? 0,
      baseline: before,
      current: after,
    });
  }
  const identical = aligned.added.length === 0 &&
    aligned.removed.length === 0 && aligned.moved.length === 0 &&
    trackDivergence.length === 0;
  return {
    version: 1,
    trace: current.trace,
    baseline,
    current,
    identical,
    eventsAdded: aligned.added,
    eventsRemoved: aligned.removed,
    eventsMoved: aligned.moved,
    trackDivergence,
    counters: { baseline: baseline.counters, current: current.counters },
    timing: { baseline: baseline.timing, current: current.timing },
  };
}

/** Every `.json`/`.jsonl`/`.jsonl.gz` trace in a directory, sorted. */
export async function listTraceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile) continue;
    if (/\.(json|jsonl|jsonl\.gz)$/i.test(entry.name)) {
      out.push(`${dir.replace(/[\\/]$/, "")}/${entry.name}`);
    }
  }
  return out.sort();
}

/** A human summary for the CLI (no ANSI, stable for logs). */
export function formatReplayDiff(diff: KernelReplayDiff): string {
  const lines = [
    `trace: ${diff.trace}`,
    `frames: ${diff.current.frames} · ${
      diff.current.timing.msPerFrame.toFixed(4)
    } ms/frame · ${diff.current.timing.framesPerSecond.toFixed(0)} frames/s`,
    `events: ${diff.current.events.length} current${
      diff.baseline ? ` / ${diff.baseline.events.length} baseline` : ""
    }`,
    `added: ${diff.eventsAdded.length}  removed: ${diff.eventsRemoved.length}  moved: ${diff.eventsMoved.length}  state-divergences: ${diff.trackDivergence.length}`,
  ];
  if (diff.identical) lines.push("verdict: identical");
  for (const event of diff.eventsAdded.slice(0, 8)) {
    lines.push(`  + ${event.type} ${event.key} @ ${event.t.toFixed(3)}s`);
  }
  for (const event of diff.eventsRemoved.slice(0, 8)) {
    lines.push(`  - ${event.type} ${event.key} @ ${event.t.toFixed(3)}s`);
  }
  for (const move of diff.eventsMoved.slice(0, 8)) {
    lines.push(
      `  ~ ${move.type} ${move.key} ${move.baselineT.toFixed(3)} -> ${
        move.currentT.toFixed(3)
      }s (${move.deltaMs.toFixed(1)} ms)`,
    );
  }
  return lines.join("\n");
}
