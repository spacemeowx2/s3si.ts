/**
 * The assist decision state machine.
 *
 * Everything between "the model saw a round badge" and "this was an assist"
 * lives here, on one clock:
 *
 *   playfield frames ──► AssistEpisodeTracker ──► pending ±1.5 s window
 *                              │                        │
 *   top-HUD icon flips ──► EnemyDeathGate ◄──────────────┘  (one death per event)
 *
 * The pipeline owns the `PlayfieldClock` and passes one `now` per frame, so the
 * tracker and the gate cannot disagree about time (D2), and `tick()` runs on
 * every frame including frames with no detection, so an open badge always gets
 * the chance to go stale and close (D1).
 *
 * The machine is pure and model-free, which is why the CI trace replay
 * (`assist_trace.test.ts`) can drive this exact class from a JSON recording
 * without ONNX, a GPU or a video decoder.
 */

import {
  type AssistEpisode,
  AssistEpisodeTracker,
  type EpisodeTrackerOptions,
  type EpisodeTrackerStats,
  type MarkerDetection,
} from "./assist_episodes.ts";
import {
  type EnemyDeath,
  EnemyDeathGate,
  type EnemyDeathGateOptions,
} from "./enemy_death_gate.ts";
import {
  type FrameSize,
  type NormX,
  type NormY,
  type PlayfieldTimeSec,
  plusSeconds,
} from "./domain_types.ts";

/** What the screen is showing on this frame. */
export type AssistScene =
  /** The playfield HUD is up: detections and enemy icons are evidence. */
  | "playfield"
  /** A full-screen view replaced the playfield (open map, death cam). */
  | "hidden"
  /** The battle is over (menu, result screen, finish): nothing can continue. */
  | "ended";

/** One frame of evidence, already decoded and already on the playfield clock. */
export type AssistFrame = {
  /** `PlayfieldClock.at(frame.t)` for this frame. */
  now: PlayfieldTimeSec;
  scene: AssistScene;
  /** Marker detections; empty when inference was skipped or found nothing. */
  detections: readonly MarkerDetection[];
  /** Top-HUD enemy alive flags, or null when the strip is not readable. */
  slots: readonly boolean[] | null;
  frame: FrameSize;
};

/** A marker that survived tracking *and* the enemy-death gate. */
export type AssistHit = {
  startP: PlayfieldTimeSec;
  endP: PlayfieldTimeSec;
  x: NormX;
  y: NormY;
  votes: number;
  confidence: number;
  /** The alive -> dead transition this assist spent. */
  death: EnemyDeath;
};

export type AssistTickResult = {
  /** Assists to put on the wire, in decision order. */
  assists: AssistHit[];
  /** Enemy deaths opened on this frame, for the L1 -> L2 window scheduler. */
  deaths: EnemyDeath[];
  /** False until the top HUD has produced at least one usable reading. */
  gateActive: boolean;
};

export type AssistEventMachineOptions =
  & EpisodeTrackerOptions
  & EnemyDeathGateOptions
  & {
    /** Distance the enemy icon may lag behind its marker, ± this value. */
    assistWindowSeconds?: number;
  };

export type AssistMachineStats = {
  /** Episode accounting from the tracker. */
  episodes: EpisodeTrackerStats;
  /** Episodes still being tracked (opened, not yet closed). */
  open: number;
  /** Episodes closed with no enemy death to explain them (fixed HUD, "Nice!"). */
  filtered: number;
  /** Episodes that became an assist event. */
  emitted: number;
  /** Episodes still waiting for their ±1.5 s window to close. */
  pending: number;
};

export class AssistEventMachine {
  #tracker: AssistEpisodeTracker;
  #gate: EnemyDeathGate;
  #pending: Array<{ episode: AssistEpisode; decideAt: PlayfieldTimeSec }> = [];
  #decideDelay: number;
  #filtered = 0;
  #emitted = 0;

  constructor(options: AssistEventMachineOptions = {}) {
    this.#tracker = new AssistEpisodeTracker(options);
    this.#gate = new EnemyDeathGate(options);
    this.#decideDelay = options.assistWindowSeconds ??
      this.#gate.assistWindowSeconds;
  }

  /** True once the top HUD has produced a usable enemy reading. */
  get gateActive(): boolean {
    return this.#gate.active;
  }

  get pendingCount(): number {
    return this.#pending.length;
  }

  get stats(): AssistMachineStats {
    return {
      episodes: this.#tracker.stats,
      open: this.#tracker.openCount,
      filtered: this.#filtered,
      emitted: this.#emitted,
      pending: this.#pending.length,
    };
  }

  /** New battle: forget every episode, death and anchor. */
  reset(): void {
    this.#tracker.reset();
    this.#gate.reset();
    this.#pending = [];
    this.#filtered = 0;
    this.#emitted = 0;
  }

  /**
   * The battle ended: drop the open episodes (they can never close) while
   * keeping already-proposed markers, whose death window may still be judged.
   */
  suppress(): void {
    this.#tracker.suppress();
  }

  /**
   * Spend an enemy death on a kill read from the feed.
   *
   * `t` is a playfield instant; the pipeline maps `event.t` through
   * `PlayfieldClock.toPlayfield()` before calling, so a kill read during a
   * death cam cannot steal a death by wall-clock distance.
   */
  consumeKill(t: PlayfieldTimeSec): EnemyDeath | null {
    return this.#gate.consumeKill(t);
  }

  /**
   * Advance the machine by exactly one frame.
   *
   * There is no early exit: `scene === "hidden"` still ticks the tracker with
   * an empty detection list on a frozen clock, and `scene === "ended"`
   * suppresses before returning.  Call it once per processed frame.
   */
  tick(input: AssistFrame): AssistTickResult {
    const assists: AssistHit[] = [];
    const deaths: EnemyDeath[] = [];
    // Judge first: a marker whose window closed must be decided even on the
    // frame the map opens, otherwise it is stranded in the queue forever.
    this.#resolveDue(input.now, assists);

    if (input.scene === "ended") {
      this.#tracker.suppress();
      return { assists, deaths, gateActive: this.#gate.active };
    }
    // Slots are only evidence while the top strip is actually on screen.
    if (input.scene === "playfield" && input.slots) {
      for (const death of this.#gate.updateSlots(input.now, input.slots)) {
        deaths.push(death);
      }
    }
    const detections = input.scene === "playfield" ? input.detections : [];
    for (
      const episode of this.#tracker.tick(input.now, detections, input.frame)
    ) {
      this.#pending.push({
        episode,
        decideAt: plusSeconds(episode.endP, this.#decideDelay),
      });
    }
    // A brand-new episode is never due yet; this keeps the queue drained when
    // the clock jumped (a resumed replay) without a second code path.
    this.#resolveDue(input.now, assists);
    return { assists, deaths, gateActive: this.#gate.active };
  }

  /** Decide every pending marker whose ±window has closed. */
  #resolveDue(now: PlayfieldTimeSec, out: AssistHit[]): void {
    if (this.#pending.length === 0) return;
    const keep: Array<{ episode: AssistEpisode; decideAt: PlayfieldTimeSec }> =
      [];
    for (const pending of this.#pending) {
      if (pending.decideAt > now) {
        keep.push(pending);
        continue;
      }
      const episode = pending.episode;
      const death = this.#gate.consumeAssist(episode.startP, episode.endP);
      if (!death) {
        // No enemy left the field around it: HUD plate, "Nice!" bubble, ...
        this.#filtered++;
        continue;
      }
      this.#emitted++;
      out.push({
        startP: episode.startP,
        endP: episode.endP,
        x: episode.x,
        y: episode.y,
        votes: episode.votes,
        confidence: episode.confidence,
        death,
      });
    }
    this.#pending = keep;
  }
}
