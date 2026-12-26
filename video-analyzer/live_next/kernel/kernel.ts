/**
 * `MatchKernel`: the pure, deterministic recognition core.
 *
 * This class is the second half of the live pipeline.  It owns every state
 * machine that decides *what happened in the match* — the screen FSM, the
 * kill-feed counter, the assist episode tracker, the enemy-death gate, the
 * two-stage L1/L2 window and the one playfield clock — and it is fed exactly
 * one thing: a {@link FrameObservation}.
 *
 * It is deliberately incapable of:
 *
 *   - reading a file or opening a socket (no IO),
 *   - running ONNX / OCR / a camera (no models),
 *   - reading the wall clock or randomness (`Date.now`, `Math.random`),
 *   - touching the DOM.
 *
 * `verify/live-next-lint.ts` enforces the first three, and `kernel/fuzz.test.ts`
 * feeds it adversarial streams to prove it terminates without NaN, deadlocks or
 * duplicate badge counts.  The practical consequence is that a 13-disc
 * recording becomes a few MB of JSONL and a behaviour question becomes a
 * millisecond replay instead of a GPU run.
 *
 * `step()` returns the new state, the events that became final on this tick and
 * a structured list of `transitions` (machine, from, to, reason).  The
 * transitions are what the R2 time machine renders: "at 168.4 s the screen went
 * dead -> live because the respawn countdown disappeared for 3 frames".
 */

import { AssistEventMachine, type AssistHit } from "../assist_events.ts";
import type { EpisodeTrackerOptions } from "../assist_episodes.ts";
import {
  type FrameSize,
  frameSize,
  normX,
  normY,
  type PlayfieldTimeSec,
  wallSec,
} from "../domain_types.ts";
import {
  type EnemyDeath,
  type EnemyDeathGateOptions,
} from "../enemy_death_gate.ts";
import { PlayfieldClock } from "../playfield_clock.ts";
import {
  type Observation,
  OnlineFusion,
  type State as ScreenState,
  type StepEvent,
} from "../temporal.ts";
import { TwoStageGate, type TwoStageGateOptions } from "../two_stage_gate.ts";
import {
  type AssistDetectionObservation,
  type FeedEventObservation,
  type FeedRowObservation,
  type FrameObservation,
  OBSERVATION_VERSION,
} from "./observation.ts";
import { KERNEL_STATE_GRAPH, type KernelStateGraph } from "./graph.ts";

/** The marker crop the assist model runs on (`MARKER_W` x `MARKER_H`). */
export const DEFAULT_MARKER_FRAME = frameSize(640, 360);

/** A complete, serialisable snapshot after one `step()`. */
export type KernelState = {
  frame: number;
  t: number;
  screen: ScreenState;
  session_id: number | null;
  session_open: boolean;
  scene: "playfield" | "hidden" | "ended";
  playfield: number;
  playfield_paused: boolean;
  kills: number;
  assists: number;
  deaths: number;
  enemy_deaths: number;
  sessions: number;
  assist_open: number;
  assist_pending: number;
  assist_filtered: number;
  gate_active: boolean;
  l2_open: boolean;
};

/**
 * A normalised recognition event.
 *
 * `t` is the causal instant on the analyzer clock; `emittedAt` is the tick that
 * made the event final.  They differ for a physical kill-feed capsule, which is
 * counted at the frame it first appeared but only becomes an event after the
 * second detection proves it is not a one-frame detector glitch.  Keeping both
 * is what lets the replay diff say "same event, emitted 0.2 s later" instead of
 * "one event removed, one added".
 */
export type KernelEvent = {
  type:
    | "session_start"
    | "session_end"
    | "death_start"
    | "death_end"
    | "kill"
    | "assist"
    | "enemy_death"
    | "clock_pause"
    | "clock_resume"
    | "l2_window";
  /** Causal analyzer time (seconds). */
  t: number;
  /** Tick time of the frame that emitted it (monotonic). */
  emittedAt: number;
  /** Stable identity used by the replay diff to align baseline/current. */
  key: string;
  detail?: Record<string, string | number | boolean | null>;
};

/** One state-machine transition with the reason it happened. */
export type KernelTransition = {
  t: number;
  machine: "screen" | "session" | "playfield" | "assist" | "l2";
  from: string;
  to: string;
  reason: string;
};

export type KernelStepResult = {
  state: KernelState;
  events: KernelEvent[];
  transitions: KernelTransition[];
};

export type MatchKernelOptions = {
  maxFrames?: number;
  maxHistory?: number;
  markerFrame?: FrameSize;
  episodes?: EpisodeTrackerOptions;
  enemyGate?: EnemyDeathGateOptions;
  twoStage?: TwoStageGateOptions;
};

const FLAG = (value: unknown): boolean | null =>
  value === true ? true : value === false ? false : null;

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/**
 * Coerce an adversarial observation into the shape the state machines assume.
 *
 * The live sensor stack already decodes finite, in-frame values, so this is a
 * no-op for real recordings.  It exists for the property-based gate: a
 * `FrameObservation` read from a hostile stream may contain `NaN`, a 0x0 marker
 * frame or a 10 000-slot enemy array, and no of that may reach `Float32Array`
 * maths.  Sanitising at the kernel boundary keeps the invariant "no NaN leaves
 * the kernel" true without weakening the parsers.
 */
export function sanitizeFrameObservation(
  input: FrameObservation,
  fallbackFrame: FrameSize = DEFAULT_MARKER_FRAME,
): FrameObservation {
  const screen = input.screen ?? {} as FrameObservation["screen"];
  const feed = input.feed ?? {} as FrameObservation["feed"];
  const markers = input.markers ?? {} as FrameObservation["markers"];
  const width = finiteOr(markers.width, fallbackFrame.width);
  const height = finiteOr(markers.height, fallbackFrame.height);
  const safeWidth = width > 0 ? width : fallbackFrame.width;
  const safeHeight = height > 0 ? height : fallbackFrame.height;

  const rows: FeedRowObservation[] = Array.isArray(feed.rows)
    ? feed.rows.filter((row) => row && typeof row === "object").map((row) => ({
      marker: typeof row.marker === "string" ? row.marker : null,
      victim: typeof row.victim === "string" ? row.victim : null,
      key: typeof row.key === "string" ? row.key : null,
      confidence: typeof row.confidence === "number" &&
          Number.isFinite(row.confidence)
        ? clamp(row.confidence, 0, 1)
        : undefined,
      y: typeof row.y === "number" && Number.isFinite(row.y)
        ? row.y
        : undefined,
    }))
    : [];

  const cards = Array.isArray(feed.cards)
    ? feed.cards.filter((card) => card && typeof card === "object").map(
      (card) => ({
        y: finiteOr(card.y, 0),
        fingerprint: Array.isArray(card.fingerprint)
          ? card.fingerprint.map((value) => finiteOr(value, 0))
          : [],
      }),
    )
    : [];

  const events: FeedEventObservation[] = Array.isArray(feed.events)
    ? feed.events.filter((event) =>
      event && typeof event === "object" &&
      (event.source === "card" || event.source === "yolo" ||
        event.source === "enemy_death")
    )
    : [];

  const assists: AssistDetectionObservation[] = Array.isArray(input.assists)
    ? input.assists.filter((det) =>
      det && typeof det === "object" &&
      (det.label === "kill" || det.label === "assist")
    ).map((det) => ({
      label: det.label,
      score: clamp(finiteOr(det.score, 0), 0, 1),
      x: clamp(finiteOr(det.x, 0.5), 0, 1),
      y: clamp(finiteOr(det.y, 0.5), 0, 1),
      w: clamp(finiteOr(det.w, 0.01), 0, 1),
      h: clamp(finiteOr(det.h, 0.01), 0, 1),
    }))
    : [];

  const slots =
    Array.isArray(input.enemy?.slots) && input.enemy.slots.length > 0
      ? input.enemy.slots.slice(0, 4).map((value) => value === true).concat(
        new Array(Math.max(0, 4 - Math.min(4, input.enemy.slots.length))).fill(
          true,
        ),
      )
      : null;

  return {
    v: OBSERVATION_VERSION,
    frame: Math.max(0, Math.floor(finiteOr(input.frame, 0))),
    t: finiteOr(input.t, 0),
    frameMs: typeof input.frameMs === "number" && Number.isFinite(input.frameMs)
      ? input.frameMs
      : undefined,
    screen: {
      active: screen.active !== false,
      scene: screen.scene,
      map_open: FLAG(screen.map_open),
      hud: FLAG(screen.hud),
      menu: FLAG(screen.menu),
      finish_banner: FLAG(screen.finish_banner),
      result_screen: FLAG(screen.result_screen),
    },
    timer: input.timer && typeof input.timer === "object"
      ? {
        visible: input.timer.visible === true,
        seconds: typeof input.timer.seconds === "number" &&
            Number.isFinite(input.timer.seconds)
          ? input.timer.seconds
          : null,
      }
      : null,
    death_banner: FLAG(input.death_banner),
    respawn: input.respawn && typeof input.respawn === "object"
      ? {
        visible: input.respawn.visible === true,
        seconds: typeof input.respawn.seconds === "number" &&
            Number.isFinite(input.respawn.seconds)
          ? input.respawn.seconds
          : null,
      }
      : null,
    feed: {
      observed: feed.observed !== false,
      cards,
      rows,
      events,
    },
    assists,
    assistEvaluated: input.assistEvaluated === true,
    probeAssist: input.probeAssist === true,
    markers: { width: safeWidth, height: safeHeight },
    enemy: {
      slots,
      count: typeof input.enemy?.count === "number" &&
          Number.isFinite(input.enemy.count)
        ? clamp(input.enemy.count, 0, 4)
        : null,
    },
    objective: input.objective && typeof input.objective === "object"
      ? {
        myRemaining: finiteOr(input.objective.myRemaining, 100),
        enemyRemaining: finiteOr(input.objective.enemyRemaining, 100),
        myPenalty: typeof input.objective.myPenalty === "number"
          ? input.objective.myPenalty
          : undefined,
        enemyPenalty: typeof input.objective.enemyPenalty === "number"
          ? input.objective.enemyPenalty
          : undefined,
        myLead: finiteOr(input.objective.myLead, 0),
        mode: typeof input.objective.mode === "string"
          ? input.objective.mode
          : undefined,
      }
      : null,
    special: input.special && typeof input.special === "object"
      ? {
        self: Array.isArray(input.special.self)
          ? input.special.self.map(Boolean)
          : null,
        enemy: Array.isArray(input.special.enemy)
          ? input.special.enemy.map(Boolean)
          : null,
      }
      : null,
  };
}

/** Project a sanitised observation into the shape the temporal FSM expects. */
function toTemporalObservation(obs: FrameObservation): Observation {
  return {
    t: obs.t,
    map: obs.screen.map_open,
    hud: obs.screen.hud,
    menu: obs.screen.menu,
    finish_banner: obs.screen.finish_banner,
    result_screen: obs.screen.result_screen,
    timer: obs.timer,
    death_banner: obs.death_banner,
    respawn: obs.respawn,
    feed: obs.feed.rows.length ? obs.feed.rows[obs.feed.rows.length - 1] : null,
    feedRows: obs.feed.rows,
    feedCards: obs.feed.cards.map((card) => ({
      y: card.y,
      fingerprint: { patch: Float32Array.from(card.fingerprint) },
    })),
    feedObserved: obs.feed.observed,
    events: obs.feed.events,
    overlay: null,
  };
}

/** The assist machine's scene rule, mirroring `pipeline.ts` exactly. */
function assistScene(
  obs: FrameObservation,
  screen: ScreenState,
): "playfield" | "hidden" | "ended" {
  // The sensor half records the scene it classified (it is the same rule the
  // pipeline applies to `signals` + the previous FSM state).  Using the recorded
  // value keeps a replay exact even when a trace only carries the scene, while
  // an observation without one still derives it from the flags below.
  if (obs.screen.scene) return obs.screen.scene;
  if (
    !obs.screen.active || obs.screen.menu === true ||
    obs.screen.result_screen === true || screen === "finish"
  ) {
    return "ended";
  }
  if (
    obs.screen.map_open === true || screen === "map" || screen === "dead_map"
  ) {
    return "hidden";
  }
  return "playfield";
}

/** Why the screen FSM moved, in the vocabulary the R2 diff displays. */
function screenReason(obs: FrameObservation): string {
  if (obs.screen.result_screen === true) return "result_screen";
  if (obs.screen.finish_banner === true) return "finish_banner";
  if (obs.screen.menu === true) return "menu";
  if (obs.screen.map_open === true) return "map_open";
  if (obs.death_banner === true || obs.respawn?.visible === true) {
    return "death_evidence";
  }
  if (obs.screen.hud === true || (obs.timer?.seconds ?? 0) > 0) {
    return "hud_or_timer";
  }
  return "hud_lost";
}

function keyOfTemporal(event: StepEvent): string {
  switch (event.type) {
    case "session_start":
      return `session_start:${event.session_id ?? 0}`;
    case "session_end":
      return `session_end:${event.session_id ?? 0}`;
    case "death_start":
      return `death_start:${event.episode_id ?? 0}`;
    case "death_end":
      return `death_end:${event.episode_id ?? 0}`;
    case "kill_feed":
      return `kill:${event.marker ?? "?"}:${event.victim ?? "?"}`;
  }
}

export class MatchKernel {
  #fusion: OnlineFusion;
  #assists: AssistEventMachine;
  #playfield = new PlayfieldClock();
  #stageGate: TwoStageGate;
  #markerFrame: FrameSize;
  #screen: ScreenState = "idle";
  #scene: KernelState["scene"] = "playfield";
  #frame = 0;
  #lastT = 0;
  #kills = 0;
  #assistsCount = 0;
  #deaths = 0;
  #enemyDeaths = 0;
  #sessions = 0;
  #gateActive = false;
  #l2Open = false;
  #lastL2TransitionT = -Infinity;

  constructor(options: MatchKernelOptions = {}) {
    this.#fusion = new OnlineFusion({
      maxFrames: options.maxFrames ?? 64,
      maxHistory: options.maxHistory ?? Infinity,
    });
    this.#assists = new AssistEventMachine({
      ...options.episodes,
      ...options.enemyGate,
    });
    this.#stageGate = new TwoStageGate(options.twoStage);
    this.#markerFrame = options.markerFrame ?? DEFAULT_MARKER_FRAME;
  }

  /** The state chart this kernel implements, generated from its constants. */
  static get stateGraph(): KernelStateGraph {
    return KERNEL_STATE_GRAPH;
  }

  get stateGraph(): KernelStateGraph {
    return KERNEL_STATE_GRAPH;
  }

  get state(): KernelState {
    return this.#snapshot();
  }

  /**
   * Advance exactly one frame.
   *
   * Order is behaviour, not style.  It mirrors `LivePipeline.process()`:
   *
   *   1. screen FSM + kill-feed counter (`OnlineFusion.step`)
   *   2. session start resets the assist machine / playfield clock / L2 gate
   *   3. feed kills spend an enemy death and open an L2 window
   *   4. playfield clock pause/resume for this frame's scene
   *   5. L1 window decision, enemy-slot update, assist tick (every frame)
   *   6. opened enemy deaths feed the next frames' L2 windows
   *
   * Any return in the middle of 5 would strand a badge (the D1 bug), so the
   * method has exactly one exit.
   */
  step(input: FrameObservation): KernelStepResult {
    const obs = sanitizeFrameObservation(input, this.#markerFrame);
    this.#frame = Math.max(this.#frame + 1, obs.frame || 0);
    // A recording can repeat a timestamp or jump backwards after a reconnect.
    // The causal machines must see one monotonic clock; clamp only the clock,
    // never the recorded `t` in diagnostics.
    const t = Math.max(obs.t, this.#lastT);
    this.#lastT = t;
    obs.t = t;

    const transitions: KernelTransition[] = [];
    const events: KernelEvent[] = [];
    const emittedAt = t;

    // 1. Screen FSM + physical feed counter.
    const result = this.#fusion.step(toTemporalObservation(obs));
    const nextScreen = result.frame.state;
    if (nextScreen !== this.#screen) {
      transitions.push({
        t,
        machine: "screen",
        from: this.#screen,
        to: nextScreen,
        reason: screenReason(obs),
      });
      this.#screen = nextScreen;
    }
    for (const event of result.events) {
      const mapped = this.#temporalEvent(event, emittedAt);
      if (mapped) events.push(mapped);
    }

    // 2. A new battle owns a fresh assist ledger, clock and L2 schedule.
    if (result.events.some((event) => event.type === "session_start")) {
      this.#sessions++;
      this.#kills = 0;
      this.#assistsCount = 0;
      this.#deaths = 0;
      this.#enemyDeaths = 0;
      this.#playfield.reset();
      this.#assists.reset();
      this.#stageGate.reset();
      this.#gateActive = false;
      this.#l2Open = false;
      transitions.push({
        t,
        machine: "assist",
        from: "assist_ledger",
        to: "gate_inactive",
        reason: "session_start reset",
      });
    }

    // 3. A feed kill is causal evidence: it spends one enemy death and opens
    //    the expensive-detector window while the HUD icon catches up.
    for (const event of result.events) {
      if (event.type !== "kill_feed" || event.marker !== "kill") continue;
      this.#kills++;
      this.#assists.consumeKill(
        this.#playfield.toPlayfield(wallSec(event.t)),
      );
      this.#stageGate.observeKill(event.t);
    }

    // 4. The assist scene is this frame's screen state plus the battle gate.
    const scene = assistScene(obs, this.#screen);
    const wallT = wallSec(t);
    const wasPaused = this.#playfield.paused;
    const now = this.#playfield.at(wallT);
    if (scene === "hidden") this.#playfield.pause(wallT);
    else if (scene === "playfield") this.#playfield.resume(wallT);
    if (this.#playfield.paused !== wasPaused) {
      transitions.push({
        t,
        machine: "playfield",
        from: wasPaused ? "paused" : "running",
        to: this.#playfield.paused ? "paused" : "running",
        reason: scene === "hidden" ? "scene_hidden" : "scene_playfield",
      });
      events.push({
        type: this.#playfield.paused ? "clock_pause" : "clock_resume",
        t: Number(t.toFixed(6)),
        emittedAt,
        key: `clock:${this.#playfield.paused ? "pause" : "resume"}:${
          now.toFixed(3)
        }`,
        detail: { playfield: Number(now.toFixed(3)) },
      });
    }
    if (scene !== this.#scene) {
      transitions.push({
        t,
        machine: "playfield",
        from: this.#scene,
        to: scene,
        reason: `scene:${scene}`,
      });
      this.#scene = scene;
    }

    // 5. L2 scheduling. `beginFrame` runs on every frame (including ended/hidden
    //    ones) so the skip ratio means what it says.
    if (obs.probeAssist && scene === "playfield") {
      this.#stageGate.observePossibleDeath(t);
    }
    const l2Open = this.#stageGate.beginFrame(t);
    if (l2Open !== this.#l2Open && t !== this.#lastL2TransitionT) {
      transitions.push({
        t,
        machine: "l2",
        from: this.#l2Open ? "l2_open" : "l2_closed",
        to: l2Open ? "l2_open" : "l2_closed",
        reason: l2Open ? "window_open" : "window_expired",
      });
      this.#l2Open = l2Open;
      this.#lastL2TransitionT = t;
    }

    const detections = scene === "playfield" ? obs.assists : [];
    const tick = this.#assists.tick({
      now,
      scene,
      detections: detections.map((detection) => ({
        label: detection.label,
        score: detection.score,
        x: normX(detection.x),
        y: normY(detection.y),
        w: detection.w,
        h: detection.h,
      })),
      slots: scene === "playfield" ? obs.enemy.slots : null,
      frame: this.#markerFrame,
    });
    if (tick.gateActive !== this.#gateActive) {
      transitions.push({
        t,
        machine: "assist",
        from: this.#gateActive ? "gate_active" : "gate_inactive",
        to: tick.gateActive ? "gate_active" : "gate_inactive",
        reason: tick.gateActive
          ? "enemy_slots_observed"
          : "enemy_slots_unobserved",
      });
      this.#gateActive = tick.gateActive;
    }
    if (scene === "playfield" && l2Open && obs.assistEvaluated) {
      // The recorded flag is authoritative: inference can legitimately return
      // zero boxes, which must still count as an evaluated frame.
      this.#stageGate.noteEvaluated();
    }
    this.#stageGate.observeDeaths(t, tick.deaths);
    for (const death of tick.deaths) {
      this.#enemyDeaths++;
      events.push(this.#enemyDeathEvent(death, emittedAt, now));
      transitions.push({
        t,
        machine: "assist",
        from: "gate_active",
        to: "enemy_death",
        reason: `slot ${death.slot ?? "?"} alive -> dead`,
      });
    }
    for (const hit of tick.assists) {
      this.#assistsCount++;
      events.push(this.#assistEvent(hit, emittedAt));
      transitions.push({
        t,
        machine: "assist",
        from: "episode_pending",
        to: "assist_emitted",
        reason: `enemy death ${hit.death.id} inside ±pair window`,
      });
    }

    // 6. The gate consumed this frame's readings; publish the new snapshot.
    return {
      state: this.#snapshot(),
      events,
      transitions,
    };
  }

  /**
   * Flush a recording whose last frames were cut (camera stop, file EOF).
   *
   * `OnlineFusion.finalize()` closes an open session/death at the last frame;
   * this wrapper only normalises those events and never invents a frame.
   */
  finish(): KernelStepResult {
    const events = this.#fusion.finalize().map((event) =>
      this.#temporalEvent(event, this.#lastT)
    ).filter((event): event is KernelEvent => event !== null);
    return { state: this.#snapshot(), events, transitions: [] };
  }

  #snapshot(): KernelState {
    const session = this.#fusion.sessions[this.#fusion.sessions.length - 1];
    const stats = this.#assists.stats;
    return {
      frame: this.#frame,
      t: this.#lastT,
      screen: this.#screen,
      session_id: session?.id ?? null,
      session_open: this.#fusion.sessionOpen,
      scene: this.#scene,
      playfield: Number(this.#playfield.now.toFixed(6)),
      playfield_paused: this.#playfield.paused,
      kills: this.#kills,
      assists: this.#assistsCount,
      deaths: this.#deaths,
      enemy_deaths: this.#enemyDeaths,
      sessions: this.#sessions,
      assist_open: stats.open,
      assist_pending: stats.pending,
      assist_filtered: stats.filtered,
      gate_active: this.#gateActive,
      l2_open: this.#l2Open,
    };
  }

  #temporalEvent(event: StepEvent, emittedAt: number): KernelEvent | null {
    // The pipeline drops assist/death feed rows from the kill counter; only a
    // confirmed kill row increments K.  Mirroring that here keeps the replay
    // diff honest (the old `#mapEvent` did the same filter).
    if (event.type === "kill_feed" && event.marker !== "kill") return null;
    if (event.type === "death_start") this.#deaths++;
    const detail: Record<string, string | number | boolean | null> = {};
    if (event.session_id !== undefined) detail.session_id = event.session_id;
    if (event.episode_id !== undefined) detail.episode_id = event.episode_id;
    if (event.marker !== undefined) detail.marker = event.marker;
    if (event.victim !== undefined) detail.victim = event.victim;
    if (event.confidence !== undefined) {
      detail.confidence = Number(event.confidence.toFixed(4));
    }
    if (event.duration !== undefined) detail.duration = event.duration;
    const type: KernelEvent["type"] = event.type === "kill_feed"
      ? "kill"
      : event.type;
    return {
      type,
      t: event.t,
      emittedAt,
      key: keyOfTemporal(event),
      detail,
    };
  }

  #enemyDeathEvent(
    death: EnemyDeath,
    emittedAt: number,
    now: PlayfieldTimeSec,
  ): KernelEvent {
    return {
      type: "enemy_death",
      t: Number(this.#playfield.toWall(death.t)),
      emittedAt,
      key: `enemy_death:${death.slot ?? "count"}:${death.id}`,
      detail: {
        slot: death.slot,
        playfield: Number(now.toFixed(3)),
      },
    };
  }

  #assistEvent(hit: AssistHit, emittedAt: number): KernelEvent {
    return {
      type: "assist",
      t: Number(this.#playfield.toWall(hit.startP)),
      emittedAt,
      key: `assist:${hit.startP.toFixed(3)}:${hit.x.toFixed(3)}:${
        hit.y.toFixed(3)
      }`,
      detail: {
        endP: Number(hit.endP.toFixed(3)),
        votes: hit.votes,
        confidence: Number(hit.confidence.toFixed(4)),
        death_id: hit.death.id,
      },
    };
  }
}

/** Construct a kernel; convenience for replay and tests. */
export function createMatchKernel(
  options: MatchKernelOptions = {},
): MatchKernel {
  return new MatchKernel(options);
}
