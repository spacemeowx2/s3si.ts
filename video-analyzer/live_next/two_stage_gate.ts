/**
 * Two-stage event gating for the live visual pipeline.
 *
 * L1 is the cheap, always-on stage: it reads the top HUD enemy slots and runs
 * `EnemyDeathGate`, so it can name the exact time window in which an assist
 * marker is even possible.  L2 is the expensive stage: a full-frame YOLO
 * inference at the manifest resolution, which must only run while an L1 window
 * is open.
 *
 * The split exists because running a small-object detector on every frame is
 * both wasteful and, at 640x360, inaccurate.  Outside a window the pipeline
 * skips L2 preprocessing *and* ONNX inference entirely and records the skip
 * ratio for `l2_frames_evaluated / total_frames` diagnostics.
 *
 * This module is pure scheduling: it owns no model and no pixels, so the
 * window arithmetic is unit-testable without ONNX or a camera.
 */

import type { MarkerDetection } from "./assist_episodes.ts";
import type { EnemyDeath } from "./enemy_death_gate.ts";

/**
 * A marker sliding off screen may only survive one normal 5 Hz read.
 * Allow one interleaved confirmation on a real subsequent frame. This
 * never opens an L2 window or moves the next regular read.
 */
export class MarkerCadence {
  #regular = -Infinity;
  #seen = -Infinity;
  #confirm = false;

  due(t: number): boolean {
    const dt = t - this.#regular;
    return dt >= 0.19 || (this.#confirm && dt >= 0.09);
  }

  submitted(t: number): void {
    if (t - this.#regular >= 0.19) this.#regular = t;
    this.#confirm = false;
  }

  detected(frameT: number, hits: readonly MarkerDetection[]): void {
    const assists = hits.filter((hit) => hit.label === "assist");
    if (!assists.length || frameT <= this.#seen) return;
    const hit = assists[0];
    this.#confirm = frameT === this.#regular && frameT - this.#seen > 1 &&
      assists.length === 1 && hit.score >= 0.7 &&
      (hit.x <= 0.06 || hit.x >= 0.94 || hit.y <= 0.1 || hit.y >= 0.9);
    this.#seen = frameT;
  }
}

/** A marker lives ~1.5-2 s and the HUD icon can lag the event. */
export const L2_DEFAULT_WINDOW_SECONDS = 2.5;
/** Bounded so a pathological HUD cannot grow the window list forever. */
export const L2_DEFAULT_MAX_WINDOWS = 8;

export interface TwoStageGateOptions {
  /** Window length after an enemy death or a kill-feed kill. */
  windowSeconds?: number;
  /** Maximum simultaneously tracked windows. */
  maxWindows?: number;
}

export type L2WindowReason = "enemy_death" | "kill_feed" | "icon_probe";

export interface L2Window {
  start: number;
  end: number;
  reason: L2WindowReason;
}

export interface TwoStageStats {
  /** Frames offered to the L1 -> L2 decision. */
  total_frames: number;
  /** Frames on which L2 (preprocessing + ONNX) actually ran. */
  l2_frames_evaluated: number;
  /** Frames skipped by the gate. */
  l2_frames_skipped: number;
  /** Activation windows opened since the last reset. */
  windows_opened: number;
  /** Skipped / total, in [0, 1]; 0 before the first frame. */
  skip_ratio: number;
  /** Fraction of frames that ran L2, in [0, 1]; 0 before the first frame. */
  evaluation_ratio: number;
}

export class TwoStageGate {
  #windows: L2Window[] = [];
  #totalFrames = 0;
  #evaluated = 0;
  #windowsOpened = 0;
  #windowSeconds: number;
  #maxWindows: number;

  constructor(options: TwoStageGateOptions = {}) {
    this.#windowSeconds = Math.max(
      0.1,
      options.windowSeconds ??
        L2_DEFAULT_WINDOW_SECONDS,
    );
    this.#maxWindows = Math.max(
      1,
      Math.floor(
        options.maxWindows ??
          L2_DEFAULT_MAX_WINDOWS,
      ),
    );
  }

  reset(): void {
    this.#windows = [];
    this.#totalFrames = 0;
    this.#evaluated = 0;
    this.#windowsOpened = 0;
  }

  /** L1: enemy icons flipped alive -> dead on this frame. */
  observeDeaths(t: number, deaths: readonly EnemyDeath[]): void {
    if (deaths.length === 0) return;
    for (const _death of deaths) this.#open(t, "enemy_death");
  }

  /**
   * L1: a kill-feed kill is faster than the HUD icon.  Opening the window on
   * the feed row prevents the marker from being skipped while the icon lags.
   */
  observeKill(t: number): void {
    this.#open(t, "kill_feed");
  }

  /** A provisional X may request two more reads while the posterior settles.
   * This only schedules pixels. It never creates an enemy-death token. */
  observePossibleDeath(t: number): void {
    this.#open(t, "icon_probe", 0.41);
  }

  /** True when `t` is inside at least one open window. */
  isActive(t: number): boolean {
    this.#prune(t);
    return this.#windows.some((window) => t >= window.start && t <= window.end);
  }

  /**
   * Start a frame.  Returns true when L2 may run.  Every call counts as one
   * `total_frames`, whether or not L2 ends up running.
   */
  beginFrame(t: number): boolean {
    this.#totalFrames++;
    return this.isActive(t);
  }

  /** Call once after a gated L2 inference actually ran on this frame. */
  noteEvaluated(): void {
    this.#evaluated++;
  }

  get windows(): readonly L2Window[] {
    return this.#windows;
  }

  stats(): TwoStageStats {
    const skipped = Math.max(0, this.#totalFrames - this.#evaluated);
    const total = this.#totalFrames;
    return {
      total_frames: total,
      l2_frames_evaluated: this.#evaluated,
      l2_frames_skipped: skipped,
      windows_opened: this.#windowsOpened,
      skip_ratio: total > 0 ? skipped / total : 0,
      evaluation_ratio: total > 0 ? this.#evaluated / total : 0,
    };
  }

  #open(
    t: number,
    reason: L2WindowReason,
    duration = this.#windowSeconds,
  ): void {
    this.#prune(t);
    let covering: L2Window | null = null;
    for (const window of this.#windows) {
      if (t >= window.start && t <= window.end) {
        covering = window;
        break;
      }
    }
    if (covering) {
      covering.end = Math.max(covering.end, t + duration);
      return;
    }
    this.#windows.push({ start: t, end: t + duration, reason });
    this.#windowsOpened++;
    this.#windows.sort((a, b) => a.start - b.start);
    while (this.#windows.length > this.#maxWindows) this.#windows.shift();
  }

  #prune(t: number): void {
    this.#windows = this.#windows.filter((window) => window.end >= t);
  }
}
