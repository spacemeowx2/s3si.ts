/**
 * Property-based fuzzing for the recognition kernel.
 *
 * The kernel is only useful if it is *total*: every stream a camera, a decoder
 * or a lossy recording can produce must terminate in a finite state with no
 * `NaN`, no stranded badge and no duplicate count.  Example tests prove the
 * cases we thought of; this generator tries to find the ones we did not.
 *
 * Properties, checked on every stream:
 *
 *   1. no exception and no non-finite number in state/events;
 *   2. event `emittedAt` is monotonic and every causal `t` is finite;
 *   3. K/A/D counters and event counts stay non-negative and bounded;
 *   4. every transient (dead / finish / result / pending assist) recovers
 *      after a run of normal playfield frames — no deadlock;
 *   5. a badge flicker inside the dedupe window counts once;
 *   6. identical detections at a different marker resolution produce the same
 *      assists (coordinate-scale invariance).
 *
 * Failures are shrunk with delta debugging to the shortest frame sequence that
 * still fails, then serialised, so the R2 page can draw the counterexample on a
 * timeline instead of a 160-frame wall of JSON.
 *
 * Everything here is deterministic: one seed reproduces the exact corpus and
 * the exact minimal counterexample.  There is no `Math.random` or `Date.now`,
 * which is also what lets this module live inside `kernel/`.
 */

import {
  createMatchKernel,
  type KernelEvent,
  type KernelState,
  MatchKernel,
} from "./kernel.ts";
import {
  type FrameObservation,
  OBSERVATION_KIND,
  OBSERVATION_VERSION,
} from "./observation.ts";
import { frameSize } from "../domain_types.ts";

export const FUZZ_CATEGORIES = [
  "dropped-frames",
  "blackout",
  "duplicate-timestamps",
  "single-frame-noise",
  "fast-scene-switch",
  "resolution-scale",
  "out-of-order-jitter",
  "badge-flicker",
] as const;

export type FuzzCategory = (typeof FUZZ_CATEGORIES)[number];

export const FUZZ_INVARIANTS = [
  "no-exception",
  "no-nan",
  "events-monotonic",
  "counters-nonnegative",
  "transient-recovers",
  "badge-cooldown",
  "scale-invariance",
  "event-bounded",
] as const;

export type FuzzInvariant = (typeof FUZZ_INVARIANTS)[number];

export type FuzzFailure = {
  invariant: FuzzInvariant;
  category: FuzzCategory;
  seed: number;
  streamIndex: number;
  message: string;
  /** Shortest frame sequence that reproduces the failure. */
  minimal: FrameObservation[];
  originalFrames: number;
  minimalFrames: number;
};

export type FuzzReport = {
  version: 1;
  seed: number;
  streams: number;
  frames: number;
  passed: number;
  failed: number;
  categories: Record<FuzzCategory, { streams: number; frames: number }>;
  invariants: Array<{ id: FuzzInvariant; checks: number; failures: number }>;
  failures: FuzzFailure[];
  timing: {
    ms: number;
    msPerFrame: number;
    framesPerSecond: number;
  };
};

export type FuzzOptions = {
  seed?: number;
  streams?: number;
  /** Base (pre-recovery) frames per stream. */
  framesPerStream?: number;
  /** Normal frames appended to prove a transient recovers. */
  recoveryFrames?: number;
  /** Skip shrink (used by the inner loop); tests keep it on. */
  shrink?: boolean;
  /** Monotonic clock injection; the kernel module never reads the wall clock. */
  now?: () => number;
};

/** Small, fast, deterministic PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = {
  next: () => number;
  int: (lo: number, hi: number) => number;
  chance: (p: number) => boolean;
  pick: <T>(items: readonly T[]) => T;
};

function makeRandom(seed: number): Random {
  const next = mulberry32(seed);
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (items) =>
      items[Math.min(items.length - 1, Math.floor(next() * items.length))],
  };
}

function baseObservation(t: number, frame: number): FrameObservation {
  return {
    v: OBSERVATION_VERSION,
    kind: OBSERVATION_KIND,
    frame,
    t,
    screen: {
      active: true,
      scene: "playfield",
      map_open: false,
      hud: true,
      menu: false,
      finish_banner: false,
      result_screen: false,
    },
    timer: { visible: true, seconds: Math.max(1, 120 - (t % 100)) },
    death_banner: false,
    respawn: null,
    feed: { observed: true, cards: [], rows: [], events: [] },
    assists: [],
    assistEvaluated: false,
    markers: { width: 640, height: 360 },
    enemy: { slots: [true, true, true, true], count: null },
    objective: null,
    special: null,
  };
}

function clone(observation: FrameObservation): FrameObservation {
  return {
    ...observation,
    screen: { ...observation.screen },
    timer: observation.timer ? { ...observation.timer } : null,
    respawn: observation.respawn ? { ...observation.respawn } : null,
    feed: {
      observed: observation.feed.observed,
      cards: observation.feed.cards.map((card) => ({
        y: card.y,
        fingerprint: [...card.fingerprint],
      })),
      rows: observation.feed.rows.map((row) => ({ ...row })),
      events: observation.feed.events.map((event) => ({ ...event })),
    },
    assists: observation.assists.map((detection) => ({ ...detection })),
    enemy: {
      slots: observation.enemy.slots ? [...observation.enemy.slots] : null,
      count: observation.enemy.count,
    },
  };
}

/**
 * Build one deterministic adversarial stream.
 *
 * A stream is injected with a handful of *physical* behaviours rather than
 * arbitrary bytes: a decoder dropping frames, a two-second blackout, the same
 * timestamp twice, a single-frame hallucinated badge, a scene cut, a resolution
 * change or timestamps that step backwards after a reconnect.  The kernel
 * sanitises the rest.
 */
export function generateStream(
  seed: number,
  index: number,
  category: FuzzCategory,
  framesPerStream: number,
): FrameObservation[] {
  const random = makeRandom(seed ^ Math.imul(index + 1, 0x9E3779B1));
  const frames: FrameObservation[] = [];
  const count = Math.max(24, framesPerStream + random.int(-16, 24));
  const dt = random.pick([0.1, 0.2]);
  let t = random.int(0, 40) + random.next() * 5;
  let frame = 0;
  let slots: boolean[] = [true, true, true, true];
  let scene: "playfield" | "hidden" | "ended" = "playfield";
  let blackoutLeft = 0;
  let nextBadgeAt = random.int(8, 20);
  let nextKillAt = random.int(12, 28);
  let badgeHold = 0;
  let badge = { x: 0.5, y: 0.5 };
  const resolution = category === "resolution-scale"
    ? random.pick([[640, 360], [320, 180], [1280, 720]])
    : [640, 360];

  if (category === "badge-flicker") {
    return badgeFlickerStream(random, t, frame, resolution);
  }

  const push = (observation: FrameObservation) => {
    observation.frame = frame++;
    observation.t = Math.max(0, Math.round(observation.t * 1e6) / 1e6);
    observation.markers = { width: resolution[0], height: resolution[1] };
    frames.push(observation);
  };

  for (let i = 0; i < count; i++) {
    // Time: normally forward, sometimes repeated, occasionally backwards.
    if (category === "duplicate-timestamps" && random.chance(0.18)) {
      // keep t unchanged
    } else if (category === "out-of-order-jitter" && random.chance(0.12)) {
      t = Math.max(0, t - random.int(1, 4) * dt / 4);
    } else if (category === "dropped-frames" && random.chance(0.1)) {
      t += dt * random.int(3, 12);
    } else {
      t += dt;
    }

    const observation = baseObservation(t, frame);

    // Scene changes.
    if (category === "fast-scene-switch" && random.chance(0.22)) {
      scene = random.pick(["playfield", "hidden", "ended"] as const);
    }
    if (category === "blackout" && i % 45 === 0) blackoutLeft = 12;
    if (blackoutLeft > 0) {
      blackoutLeft--;
      observation.screen = {
        active: false,
        scene: "hidden",
        map_open: null,
        hud: null,
        menu: null,
        finish_banner: null,
        result_screen: null,
      };
      observation.timer = null;
      observation.death_banner = null;
      observation.enemy = { slots: null, count: null };
      push(observation);
      continue;
    }
    observation.screen.scene = scene;
    observation.screen.active = scene !== "ended";
    if (scene === "hidden") {
      observation.screen.map_open = true;
      observation.enemy.slots = null;
    } else if (scene === "ended") {
      observation.screen.menu = true;
      observation.enemy.slots = null;
    }
    observation.enemy.slots = slots.slice();

    // Enemy death + assist badge: the pattern that produces a real assist.
    if (i === nextBadgeAt - 6 || (i > 0 && i % 37 === 0)) {
      slots = slots.slice();
      slots[random.int(0, 3)] = false;
    }
    if (i === nextBadgeAt) {
      badge = {
        x: 0.15 + random.next() * 0.7,
        y: 0.15 + random.next() * 0.7,
      };
      badgeHold = random.int(2, 6);
      nextBadgeAt = i + random.int(20, 40);
    }
    if (badgeHold > 0) {
      observation.assists = [{
        label: "assist",
        score: 0.9,
        x: badge.x,
        y: badge.y,
        w: 0.05,
        h: 0.09,
      }];
      observation.assistEvaluated = true;
      badgeHold--;
    }
    if (i === nextKillAt) {
      const rowY = 20;
      observation.feed = {
        observed: true,
        cards: [],
        rows: [{
          marker: "kill",
          victim: `Fuzz${random.int(1, 9)}`,
          key: `row-${i}`,
          confidence: 0.9,
          y: rowY,
        }],
        events: [],
      };
      nextKillAt = i + random.int(18, 40);
    }
    if (slots.some((alive) => !alive) && random.chance(0.08)) {
      slots = slots.map(() => true);
    }

    // Single-frame noise: one absurd frame in an otherwise sane stream.
    if (category === "single-frame-noise" && random.chance(0.06)) {
      const outside = 12;
      observation.assists = [{
        label: "assist",
        score: Number.NaN,
        x: -4,
        y: outside,
        w: Number.NaN,
        h: 0.1,
      }];
      observation.timer = { visible: true, seconds: Number.NaN };
      observation.death_banner = random.chance(0.5) ? true : null;
      observation.enemy = { slots: [true, false, true, false, true], count: 9 };
      observation.markers = { width: 0, height: Number.NaN };
    }

    // A transient right before the end; the recovery probe must resolve it.
    if (i >= count - 3 && i < count - 1) {
      if (random.chance(0.6)) {
        observation.death_banner = true;
        observation.screen.scene = "playfield";
        observation.screen.active = true;
      } else {
        observation.screen.finish_banner = true;
        observation.screen.scene = "hidden";
      }
    }

    push(observation);
  }

  return frames;
}

/**
 * A badge, a gap longer than `maxGap` but shorter than the dedupe window, the
 * same badge again.  Two enemy deaths are available, so only the dedupe anchor
 * can keep the count at one.
 */
function badgeFlickerStream(
  random: Random,
  startT: number,
  startFrame: number,
  resolution: number[],
): FrameObservation[] {
  const frames: FrameObservation[] = [];
  let t = startT;
  let frame = startFrame;
  const dt = 0.1;
  const x = 0.4 + random.next() * 0.2;
  const y = 0.4 + random.next() * 0.2;
  let slots: boolean[] = [true, true, true, true];
  const push = (observation: FrameObservation) => {
    observation.frame = frame++;
    observation.t = Math.round(t * 1e6) / 1e6;
    observation.markers = { width: resolution[0], height: resolution[1] };
    observation.enemy.slots = slots.slice();
    frames.push(observation);
  };
  const step = (apply: (observation: FrameObservation) => void) => {
    const observation = baseObservation(t, frame);
    apply(observation);
    push(observation);
    t += dt;
  };
  const badge = (observation: FrameObservation) => {
    observation.assists = [{
      label: "assist",
      score: 0.9,
      x,
      y,
      w: 0.05,
      h: 0.09,
    }];
    observation.assistEvaluated = true;
  };

  for (let i = 0; i < 3; i++) step(() => undefined);
  // First enemy death: keep the slot dead long enough to beat the 0.3 s flicker.
  slots = [false, true, true, true];
  for (let i = 0; i < 3; i++) step(() => undefined);
  for (let i = 0; i < 5; i++) step(badge);
  // Second enemy death arrives while the first badge is still on screen.
  slots = [true, false, true, true];
  for (let i = 0; i < 3; i++) step(() => undefined);
  // 1.1 s gap: longer than max_gap (1.0 s), shorter than the dedupe window.
  for (let i = 0; i < 8; i++) step(() => undefined);
  for (let i = 0; i < 5; i++) step(badge);
  slots = [true, true, true, true];
  for (let i = 0; i < 24; i++) step(() => undefined);
  return frames;
}

function recoveryFrames(
  startT: number,
  startFrame: number,
  count: number,
): FrameObservation[] {
  const frames: FrameObservation[] = [];
  for (let i = 0; i < count; i++) {
    const observation = baseObservation(
      startT + (i + 1) * 0.1,
      startFrame + i,
    );
    observation.frame = startFrame + i;
    frames.push(observation);
  }
  return frames;
}

type CheckOutcome = { invariant: FuzzInvariant; message: string } | null;

function hasNonFinite(
  value: unknown,
  path: string,
  seen: Set<unknown>,
): string | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? null : `${path} is ${value}`;
  }
  if (!value || typeof value !== "object") return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const issue = hasNonFinite(value[i], `${path}[${i}]`, seen);
      if (issue) return issue;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const issue = hasNonFinite(child, `${path}.${key}`, seen);
    if (issue) return issue;
  }
  return null;
}

function replay(frames: readonly FrameObservation[]): {
  kernel: MatchKernel;
  events: KernelEvent[];
  final: KernelState;
} {
  const kernel = createMatchKernel({
    markerFrame: frames.length
      ? frameSize(
        frames[0].markers.width || 640,
        frames[0].markers.height || 360,
      )
      : undefined,
  });
  const events: KernelEvent[] = [];
  for (const observation of frames) {
    events.push(...kernel.step(observation).events);
  }
  events.push(...kernel.finish().events);
  return { kernel, events, final: kernel.state };
}

function eventCount(
  events: readonly KernelEvent[],
  type: KernelEvent["type"],
): number {
  return events.filter((event) => event.type === type).length;
}

function scaleFrames(
  frames: readonly FrameObservation[],
  width: number,
  height: number,
): FrameObservation[] {
  return frames.map((observation) => ({
    ...clone(observation),
    markers: { width, height },
  }));
}

/**
 * Run every property against one stream.
 *
 * The recovery property is evaluated on `frames + recovery`, so a stream that
 * ends mid-death still has to leave the dead state and drain its pending queue.
 */
export function checkStream(
  frames: readonly FrameObservation[],
  category: FuzzCategory,
  recoveryCount = 60,
): CheckOutcome {
  let base: ReturnType<typeof replay>;
  try {
    base = replay(frames);
  } catch (error) {
    return {
      invariant: "no-exception",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const nan = hasNonFinite(base.final, "state", new Set()) ??
    hasNonFinite(base.events, "events", new Set());
  if (nan) return { invariant: "no-nan", message: nan };

  const last = frames.length ? frames[frames.length - 1].t : 0;
  const maxT = frames.reduce((max, frame) => Math.max(max, frame.t), last);
  let emittedAt = -Infinity;
  for (const event of base.events) {
    if (!Number.isFinite(event.t)) {
      return {
        invariant: "event-bounded",
        message: `${event.type} has a non-finite causal time`,
      };
    }
    if (event.t < -1e-6 || event.t > maxT + 1e-3) {
      return {
        invariant: "event-bounded",
        message: `${event.type} at ${event.t} is outside [0, ${maxT}]`,
      };
    }
    if (event.emittedAt < emittedAt - 1e-9) {
      return {
        invariant: "events-monotonic",
        message: `${event.type} emittedAt ${event.emittedAt} < ${emittedAt}`,
      };
    }
    emittedAt = event.emittedAt;
  }

  const kills = eventCount(base.events, "kill");
  const deaths = eventCount(base.events, "death_start");
  const assists = eventCount(base.events, "assist");
  const enemyDeaths = eventCount(base.events, "enemy_death");
  if (kills < 0 || deaths < 0 || assists < 0 || enemyDeaths < 0) {
    return {
      invariant: "counters-nonnegative",
      message: "negative event counter",
    };
  }
  if (assists > enemyDeaths) {
    return {
      invariant: "counters-nonnegative",
      message: `${assists} assists spent only ${enemyDeaths} enemy deaths`,
    };
  }
  if (kills + deaths + assists > frames.length * 2 + 8) {
    return {
      invariant: "counters-nonnegative",
      message: "more events than frames",
    };
  }

  // Deadlock: a quiet run of playfield frames must end every transient.
  const startT = last;
  const recovery = recoveryFrames(startT, frames.length, recoveryCount);
  let recovered: ReturnType<typeof replay>;
  try {
    recovered = replay([...frames, ...recovery]);
  } catch (error) {
    return {
      invariant: "no-exception",
      message: `recovery: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const final = recovered.final;
  if (
    final.screen === "dead" || final.screen === "dead_map" ||
    final.screen === "finish" || final.screen === "result"
  ) {
    return {
      invariant: "transient-recovers",
      message:
        `screen stayed ${final.screen} after ${recoveryCount} playfield frames`,
    };
  }
  if (final.assist_pending > 0) {
    return {
      invariant: "transient-recovers",
      message: `${final.assist_pending} pending assist(s) never decided`,
    };
  }

  if (category === "badge-flicker" && assists > 1) {
    return {
      invariant: "badge-cooldown",
      message: `one flickering badge counted as ${assists} assists`,
    };
  }

  if (category === "resolution-scale") {
    const width = frames[0]?.markers.width || 640;
    const height = frames[0]?.markers.height || 360;
    const other = width === 640
      ? scaleFrames(frames, 1280, 720)
      : scaleFrames(frames, 640, 360);
    const scaled = replay(other);
    const scaledAssists = eventCount(scaled.events, "assist");
    if (
      scaledAssists !== assists || scaled.final.screen !== base.final.screen
    ) {
      return {
        invariant: "scale-invariance",
        message: `${width}x${height} -> ${other[0].markers.width}x${
          other[0].markers.height
        } changed assists ${assists} -> ${scaledAssists} (screen ${base.final.screen} -> ${scaled.final.screen})`,
      };
    }
  }

  return null;
}

/** Delta-debug a failing stream to the shortest sequence that still fails. */
export function shrinkFrames(
  frames: readonly FrameObservation[],
  category: FuzzCategory,
  recoveryCount: number,
  maxEvaluations = 400,
  stillFails?: (candidate: FrameObservation[]) => boolean,
): FrameObservation[] {
  let current = frames.map(clone);
  let evaluations = 0;
  const fails = (candidate: FrameObservation[]): boolean => {
    if (evaluations++ >= maxEvaluations) return false;
    if (candidate.length === 0) return false;
    if (stillFails) return stillFails(candidate);
    return checkStream(candidate, category, recoveryCount) !== null;
  };
  let chunk = Math.max(1, Math.floor(current.length / 2));
  while (chunk >= 1) {
    let index = 0;
    let removed = false;
    while (index < current.length) {
      const candidate = current.slice(0, index).concat(
        current.slice(index + chunk),
      );
      if (fails(candidate)) {
        current = candidate;
        removed = true;
      } else {
        index += chunk;
      }
    }
    if (!removed) chunk = Math.floor(chunk / 2);
  }
  return current;
}

/** Run the corpus. Deterministic given `seed`. */
export function runFuzz(options: FuzzOptions = {}): FuzzReport {
  const seed = options.seed ?? 20261214;
  const streams = Math.max(1, options.streams ?? 1200);
  const framesPerStream = Math.max(8, options.framesPerStream ?? 120);
  const recoveryCount = Math.max(8, options.recoveryFrames ?? 60);
  const shrink = options.shrink ?? true;
  const now = options.now ?? (() => 0);
  const started = now();
  const categories = Object.fromEntries(
    FUZZ_CATEGORIES.map((category) => [category, { streams: 0, frames: 0 }]),
  ) as FuzzReport["categories"];
  const invariantStats = FUZZ_INVARIANTS.map((id) => ({
    id,
    checks: 0,
    failures: 0,
  }));
  const failures: FuzzFailure[] = [];
  let frames = 0;
  let passed = 0;

  for (let index = 0; index < streams; index++) {
    const category = FUZZ_CATEGORIES[index % FUZZ_CATEGORIES.length];
    const stream = generateStream(seed, index, category, framesPerStream);
    categories[category].streams++;
    categories[category].frames += stream.length;
    frames += stream.length;
    const outcome = checkStream(stream, category, recoveryCount);
    for (const stat of invariantStats) stat.checks++;
    if (!outcome) {
      passed++;
      continue;
    }
    for (const stat of invariantStats) {
      if (stat.id === outcome.invariant) stat.failures++;
    }
    const minimal = shrink
      ? shrinkFrames(stream, category, recoveryCount)
      : stream;
    failures.push({
      invariant: outcome.invariant,
      category,
      seed,
      streamIndex: index,
      message: outcome.message,
      minimal: minimal.slice(0, 240),
      originalFrames: stream.length,
      minimalFrames: minimal.length,
    });
  }

  const ms = Math.round((now() - started) * 1000) / 1000;
  const frameCount = Math.max(1, frames);
  return {
    version: 1,
    seed,
    streams,
    frames,
    passed,
    failed: failures.length,
    categories,
    invariants: invariantStats,
    failures,
    timing: {
      ms,
      msPerFrame: Math.round((ms / frameCount) * 1_000_000) / 1_000_000,
      framesPerSecond: ms > 0
        ? Math.round((frameCount / ms) * 1000 * 100) / 100
        : 0,
    },
  };
}

/** One-line verdict for logs. */
export function formatFuzzReport(report: FuzzReport): string {
  return `fuzz: ${report.passed}/${report.streams} streams passed · ${report.frames} frames · ${
    report.timing.msPerFrame.toFixed(4)
  } ms/frame · ${
    report.timing.framesPerSecond.toFixed(0)
  } frames/s · seed ${report.seed}`;
}
