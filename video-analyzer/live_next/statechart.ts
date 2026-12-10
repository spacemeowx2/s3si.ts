/**
 * Executable state-machine contract for the live battle overlay.
 *
 * The temporal decoder owns a tiny statechart (`STATES` in `temporal.ts`).
 * This module keeps the *rules* around that chart in one place so review can
 * read the state flow and the invariant suite can point at the same source:
 *
 *   - `INVARIANTS` is the catalogue used by `invariants.test.ts` and by the
 *     Mermaid summary script (`statechart_mermaid.ts`).
 *   - `SEMANTIC_EDGES` is the human-readable transition summary (the HMM
 *     probability table is the implementation detail).
 *   - `WipeoutLatch` encodes the "a zero is only a wipeout after the side has
 *     been seen alive in this battle" rule.
 *   - `objectiveCounterForMode` keeps Turf War out of the ranked objective
 *     score path: Turf War has a paint percentage, not a tower/zone counter.
 *
 * Nothing here reads pixels or models; it is pure state.
 *
 * `WipeoutLatch` and `objectiveCounterForMode` are the executable acceptance
 * contract for the tactical/objective readers landing in parallel: those PRs
 * must call these guards (or keep these tests green when they replace them).
 */

import type { State } from "./temporal.ts";
import { STATES } from "./temporal.ts";

export type InvariantSpec = {
  /** Stable id used by the test names and review reports. */
  id: string;
  title: string;
  /** States whose transition is constrained by the rule. */
  states: State[];
  rule: string;
};

export const INVARIANTS: InvariantSpec[] = [
  {
    id: "session-hud-occlusion",
    title: "A short non-menu HUD loss never splits the battle session",
    states: ["live", "map", "idle"],
    rule:
      "< 2.0 s without HUD/timer/menu/finish/result evidence keeps the session open and keeps K/D alive.",
  },
  {
    id: "feed-double-kill",
    title: "A double kill on a shifted top row counts both rows",
    states: ["live"],
    rule:
      "A card moving up one FEED_CARD_PITCH (65 px) is the same card; the new bottom card is a second kill.",
  },
  {
    id: "feed-slot-replacement",
    title: "A new card at the same slot after a short fade is a second kill",
    states: ["live"],
    rule:
      "A different visual signature after a visible gap plus two readings is a replacement, even inside the repeat-emit window.",
  },
  {
    id: "feed-marker-assist",
    title: "kill and assist markers both survive the feed pipeline",
    states: ["live"],
    rule:
      'No layer may hard-filter `marker !== "kill"`: the marker grammar distinguishes kill/assist/death.',
  },
  {
    id: "feed-stable-label",
    title:
      "A one-glyph high-confidence reading cannot overwrite a stable full name",
    states: ["live"],
    rule:
      "A multi-glyph spelling with two or more readings outranks single-glyph OCR noise on the same visual card.",
  },
  {
    id: "death-finish-close",
    title: "finish/result closes an open death episode immediately",
    states: ["dead", "dead_map", "finish", "result"],
    rule:
      "The end screen is not part of the death duration; death_end fires at the finish/result timestamp.",
  },
  {
    id: "wipeout-positive-latch",
    title: "A pre-battle zero is never a wipeout",
    states: ["idle", "live"],
    rule:
      "A side that has never been observed above zero in this battle cannot emit a wipeout.",
  },
  {
    id: "turf-no-ranked-score",
    title: "Turf War never exposes a ranked objective counter",
    states: ["live"],
    rule:
      "Only Splat Zones / Tower Control / Rainmaker / Clam Blitz have a remaining-counter objective; Turf War reports paint only.",
  },
];

export const SEMANTIC_EDGES: Array<{
  from: State;
  to: State;
  label: string;
}> = [
  { from: "idle", to: "live", label: "HUD + battle timer" },
  { from: "idle", to: "map", label: "X-map before battle" },
  { from: "live", to: "dead", label: "death banner" },
  { from: "live", to: "map", label: "X-map / death cam" },
  { from: "live", to: "finish", label: "finish banner" },
  { from: "live", to: "result", label: "result screen" },
  { from: "live", to: "idle", label: "menu, or ≥2 s HUD loss" },
  { from: "dead", to: "live", label: "respawn" },
  { from: "dead", to: "dead_map", label: "X-map while dead" },
  { from: "dead", to: "finish", label: "finish: close death" },
  { from: "dead", to: "result", label: "result: close death" },
  { from: "dead_map", to: "dead", label: "map closed" },
  { from: "dead_map", to: "live", label: "respawn" },
  { from: "map", to: "live", label: "map closed" },
  { from: "map", to: "dead_map", label: "death banner on map" },
  { from: "finish", to: "result", label: "results" },
  { from: "finish", to: "idle", label: "menu / next battle" },
  { from: "result", to: "idle", label: "menu" },
];

/** Mermaid `stateDiagram-v2` summary for review. */
export function renderMermaid(
  edges: Array<{ from: State; to: State; label: string }> = SEMANTIC_EDGES,
): string {
  const lines = ["stateDiagram-v2", "  [*] --> idle"];
  for (const edge of edges) {
    lines.push(`  ${edge.from} --> ${edge.to}: ${edge.label}`);
  }
  // Declare every state so an unreachable/renamed state is visible in review.
  for (const state of STATES) lines.push(`  ${state}`);
  return lines.join("\n");
}

export type WipeoutSide = "self" | "enemy";

export type WipeoutEvent = {
  type: "wipeout";
  t: number;
  side: WipeoutSide;
};

export type WipeoutOptions = {
  /** A zero count must persist this long before it counts (debounce). */
  confirmSeconds?: number;
  /** Minimum time between two wipeouts of the same team (per wave). */
  cooldownSeconds?: number;
};

type WaveTrack = {
  zeroSince: number | null;
  fired: boolean;
  lastWipeoutAt: number;
  /** The side has been observed alive at least once in this battle. */
  seenPositive: boolean;
};

/** Guards 10 Hz timestamps such as 1.3 - 1.0 = 0.30000000000000004. */
const TIME_EPSILON = 1e-6;

/**
 * Team wipeout latch.
 *
 * A wipeout is the alive count of one side reaching zero and staying there,
 * after having been observed above zero in this battle.  The debounce keeps a
 * one-frame icon misread from firing, and the per-side cooldown keeps the same
 * wave from firing again when a respawned player is immediately read dead.
 * The `seenPositive` latch is what makes pre-battle frames safe: while the top
 * HUD fades in, every slot can read dead for well over the debounce window,
 * and that zero must never mint a "wipeout" before the battle starts.
 */
export class WipeoutLatch {
  #opts: Required<WipeoutOptions>;
  #self: WaveTrack = freshTrack();
  #enemy: WaveTrack = freshTrack();

  constructor(opts: WipeoutOptions = {}) {
    this.#opts = {
      confirmSeconds: opts.confirmSeconds ?? 0.3,
      cooldownSeconds: opts.cooldownSeconds ?? 10,
    };
  }

  reset(): void {
    this.#self = freshTrack();
    this.#enemy = freshTrack();
  }

  /** One alive-count frame; returns the wipeout events that became final. */
  update(
    t: number,
    alive: { self: number; enemy: number },
    active = true,
  ): WipeoutEvent[] {
    const events: WipeoutEvent[] = [];
    if (!active) {
      this.#self.zeroSince = null;
      this.#enemy.zeroSince = null;
      return events;
    }
    for (
      const [side, track, count] of [
        ["self", this.#self, alive.self],
        ["enemy", this.#enemy, alive.enemy],
      ] as const
    ) {
      if (count > 0) {
        track.zeroSince = null;
        track.fired = false;
        track.seenPositive = true;
        continue;
      }
      // A zero before this side was ever seen alive (HUD fade-in, loading
      // screen, a reconnect mid-respawn) is not a wipeout.
      if (!track.seenPositive || track.fired) continue;
      if (track.zeroSince === null) {
        track.zeroSince = t;
        continue;
      }
      if (t - track.zeroSince + TIME_EPSILON < this.#opts.confirmSeconds) {
        continue;
      }
      if (t - track.lastWipeoutAt < this.#opts.cooldownSeconds) {
        track.fired = true;
        continue;
      }
      track.fired = true;
      track.lastWipeoutAt = t;
      events.push({ type: "wipeout", t, side });
    }
    return events;
  }
}

function freshTrack(): WaveTrack {
  return {
    zeroSince: null,
    fired: false,
    lastWipeoutAt: -Infinity,
    seenPositive: false,
  };
}

export type BattleMode =
  | "turf_war"
  | "splat_zones"
  | "tower_control"
  | "rainmaker"
  | "clam_blitz";

export type ObjectiveCounter = {
  /** This team's remaining objective points. */
  myRemaining: number;
  /** The enemy team's remaining objective points. */
  enemyRemaining: number;
};

/**
 * Ranked objective counters are only meaningful in the four Anarchy/X modes.
 * Turf War has a paint percentage (`turf_p`) and no remaining counter; emitting
 * a 100/100 tower-style score there is a fabricated stat (and a wrong result
 * screen).
 */
export function objectiveCounterForMode(
  mode: BattleMode,
  counter: ObjectiveCounter | null,
): ObjectiveCounter | null {
  return mode === "turf_war" ? null : counter;
}
