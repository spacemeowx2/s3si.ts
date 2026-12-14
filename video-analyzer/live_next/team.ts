/**
 * Eight-slot team ledger for the OCR/context/temporal live path.
 *
 * The temporal decoder owns the player's deaths and kill-feed events.  It has
 * no notion of the other seven players, so this adapter keeps the existing
 * top-HUD icon ledger and the X-map badge ledger alive beside it.  The models
 * and the measured hazard calibration are the ones under `models_b4`; no
 * per-match tuning lives here.
 *
 * The nine/slot state is sampled, not polled at video rate: the ledger is a
 * Bayesian filter over seconds, so 5 Hz is plenty and leaves CPU for OCR.
 */

import { join } from "node:path";
import type { CameraFrame } from "./camera.ts";
import type { Signals } from "./context.ts";
import { MapScreenReader } from "./map-reader.ts";
import { type RosterPush, type RosterState, RosterTracker } from "./roster.ts";

export type TeamState = RosterState & {
  slots: string[];
};

/**
 * The X-map draws four ally cards over the top-strip anchors; the classifier
 * calls them `hud` for up to ~1 s and their "alive" reads closed real enemy
 * deaths that the next map frame reopened. Latch the map for 1.5 s after two
 * consecutive map frames, and read neither screen during the flicker.
 */
export const MAP_ENTER_FRAMES = 2;
export const MAP_HOLD_SECONDS = 1.5;

export class MapSceneGate {
  #run = 0;
  #mapUntil = -Infinity;

  observe(t: number, mapOpen: boolean | null): "map" | "hud" | "unknown" {
    if (mapOpen !== true) {
      this.#run = 0;
      return t < this.#mapUntil ? "unknown" : "hud";
    }
    this.#run++;
    if (this.#run < MAP_ENTER_FRAMES) return "unknown";
    this.#mapUntil = t + MAP_HOLD_SECONDS;
    return "map";
  }
}

export class TeamLedger {
  #roster: RosterTracker;
  #map: MapScreenReader | null;
  #scene = new MapSceneGate();

  private constructor(roster: RosterTracker, map: MapScreenReader | null) {
    this.#roster = roster;
    this.#map = map;
  }

  /**
   * `map: false` keeps only the top-HUD icon model.  That is the cheap mode
   * the assist gate uses when the full ledger is not enabled: ~400 kB of
   * weights and one 560x60 inference at 5 Hz instead of the map/loadout
   * reader too.
   */
  static async create(
    modelsDir: string,
    options: { map?: boolean } = {},
  ): Promise<TeamLedger> {
    const roster = await RosterTracker.create(
      join(modelsDir, "icon3_v2.onnx"),
    );
    const map = options.map === false
      ? null
      : await MapScreenReader.create(modelsDir);
    return new TeamLedger(roster, map);
  }

  reset(): void {
    this.#roster.reset();
  }

  /** Shift the top-HUD icon windows by a 1920x1080-space offset. */
  setOffset(dx: number, dy: number): void {
    this.#roster.setOffset(dx, dy);
  }

  state(): TeamState {
    return {
      ...this.#roster.state(),
      slots: Array.from(
        { length: 8 },
        (_, index) => this.#roster.debugSlot(index).state[0].toUpperCase(),
      ),
    };
  }

  async observe(
    frame: CameraFrame,
    signals: Signals,
  ): Promise<TeamState> {
    let update: RosterPush | null = null;
    const scene = this.#scene.observe(frame.t, signals.map_open);
    if (scene === "map" && this.#map) {
      const read = await this.#map.read(frame.map, frame.enemies);
      if (read) update = this.#roster.observeMap(frame.t, read);
    } else if (scene === "hud" && signals.hud === true) {
      const reads = await this.#roster.read(frame.top);
      update = this.#roster.observe(frame.t, reads);
    }
    if (update) return { ...update.state, slots: this.state().slots };
    return this.state();
  }
}
