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

export class TeamLedger {
  #roster: RosterTracker;
  #map: MapScreenReader;

  private constructor(roster: RosterTracker, map: MapScreenReader) {
    this.#roster = roster;
    this.#map = map;
  }

  static async create(modelsDir: string): Promise<TeamLedger> {
    const [roster, map] = await Promise.all([
      RosterTracker.create(join(modelsDir, "icon3_v2.onnx")),
      MapScreenReader.create(modelsDir),
    ]);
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
    if (signals.map_open === true) {
      const read = await this.#map.read(frame.map, frame.enemies);
      if (read) update = this.#roster.observeMap(frame.t, read);
    } else if (signals.hud === true) {
      const reads = await this.#roster.read(frame.top);
      update = this.#roster.observe(frame.t, reads);
    }
    if (update) return { ...update.state, slots: this.state().slots };
    return this.state();
  }
}
