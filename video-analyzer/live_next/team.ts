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
import { MIN_DEATH_START_INTERVAL_SECONDS } from "./temporal.ts";
import { MapScreenReader } from "./map-reader.ts";
import { type RosterPush, type RosterState, RosterTracker } from "./roster.ts";

export type TeamState = RosterState & {
  slots: string[];
  /** Unconfirmed high-confidence X. May request a marker read, never a count. */
  probeAssist?: boolean;
  edges?: RosterPush["events"];
};

export class TeamLedger {
  #roster: RosterTracker;
  #map: MapScreenReader | null;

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
    let probeAssist = false;
    if (signals.map_open === true && this.#map) {
      const read = await this.#map.read(frame.map, frame.enemies);
      if (read) update = this.#roster.observeMap(frame.t, read);
    } else if (signals.hud === true) {
      const reads = await this.#roster.read(frame.top);
      // A slow posterior can confirm an X after its short assist badge
      // has gone. Capture that badge now; the gate still needs a real edge.
      probeAssist = reads.some((read, i) =>
        i >= 4 && read && read.dead >= 0.9 &&
        this.#roster.debugSlot(i).state === "alive"
      );
      update = this.#roster.observe(frame.t, reads);
    }
    if (update) {
      return {
        ...update.state,
        slots: this.state().slots,
        probeAssist,
        // Ally map badges have no stable slot identity.
        edges: signals.map_open ? [] : update.events,
      };
    }
    return this.state();
  }
}

/** Locate the player from confirmed deaths, never from weapon ordering.
 * The icon-only reader has the same eight slots as the full map ledger. */
export class PersonalSlotTracker {
  #slots: string[] = [];
  #votes = [0, 0, 0, 0];
  #last = [-Infinity, -Infinity, -Infinity, -Infinity];
  #credited = [-Infinity, -Infinity, -Infinity, -Infinity];
  #personal = -Infinity;
  #player: number | null = null;
  get player() {
    return this.#player;
  }

  observe(state: Pick<TeamState, "slots" | "edges">) {
    for (const { team, slot, t } of state.edges ?? []) {
      if (
        team === "self" && this.#slots[slot] === "A" &&
        state.slots[slot] === "D"
      ) this.#last[slot] = t;
    }
    this.#slots = state.slots.slice(0, 4);
  }

  confirm(t: number) {
    this.#personal = t;
    for (let i = 0; i < 4; i++) {
      const edge = this.#last[i];
      if (edge > this.#credited[i] && t >= edge && t - edge <= 6) {
        this.#votes[i]++;
        this.#credited[i] = edge;
      }
    }
    const max = Math.max(...this.#votes);
    this.#player =
      max >= 2 && this.#votes.indexOf(max) === this.#votes.lastIndexOf(max)
        ? this.#votes.indexOf(max)
        : null;
  }

  /** Only a previously observed transition still down at Finish is eligible. */
  finish(now: number): number | null {
    const i = this.#player;
    if (i === null || this.#slots[i] !== "D") return null;
    const at = this.#last[i];
    if (
      at < this.#personal + MIN_DEATH_START_INTERVAL_SECONDS || at >= now ||
      now - at > 6
    ) return null;
    this.#personal = at;
    return at;
  }
}
