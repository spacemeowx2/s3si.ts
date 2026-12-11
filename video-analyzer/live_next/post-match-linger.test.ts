import {
  DEFAULT_POST_MATCH_LINGER_SEC,
  MAX_POST_MATCH_LINGER_SEC,
  MIN_POST_MATCH_LINGER_SEC,
  normalizePostMatchLingerSec,
  PostMatchLinger,
} from "./post-match-linger.ts";
import type { PipelineState } from "./pipeline.ts";

function state(
  overrides: Partial<PipelineState> = {},
): PipelineState {
  return {
    type: "state",
    live: true,
    t: 100,
    battle_id: 1,
    kills: 6,
    deaths: 2,
    assists: 0,
    kills_total: 6,
    assists_filtered: 0,
    alive_self: 3,
    alive_enemy: 2,
    team_kills: 16,
    team_deaths: 7,
    battle_t: 180,
    fps: 10,
    frames: 12,
    source: "camera",
    active: true,
    kills_matched: 6,
    kills_unmatched: 0,
    ...overrides,
  };
}

/** Drive a battle to its final live state, then close it at `endT`. */
function endedBattle(
  linger: PostMatchLinger,
  endT = 200,
): void {
  linger.observe(state({ t: endT - 1, battle_t: 123 }));
  linger.endBattle(1, endT);
}

Deno.test("post-match linger defaults to 15 seconds", () => {
  const linger = new PostMatchLinger();
  if (linger.seconds !== DEFAULT_POST_MATCH_LINGER_SEC) {
    throw new Error(`default = ${linger.seconds}`);
  }
  if (DEFAULT_POST_MATCH_LINGER_SEC !== 15) {
    throw new Error("documented default changed");
  }
});

Deno.test("post-match linger clamps its configured seconds", () => {
  if (normalizePostMatchLingerSec(-4) !== MIN_POST_MATCH_LINGER_SEC) {
    throw new Error("negative value not clamped to the minimum");
  }
  if (normalizePostMatchLingerSec(999) !== MAX_POST_MATCH_LINGER_SEC) {
    throw new Error("large value not clamped to the maximum");
  }
  if (normalizePostMatchLingerSec(12.6) !== 13) {
    throw new Error("value not rounded to whole seconds");
  }
  if (
    normalizePostMatchLingerSec(Number.NaN) !== DEFAULT_POST_MATCH_LINGER_SEC
  ) {
    throw new Error("NaN did not fall back to the default");
  }
});

Deno.test("post-match linger holds the final panel for the full window", () => {
  const linger = new PostMatchLinger(15);
  endedBattle(linger, 200);
  const final = state({
    t: 201,
    active: false,
    battle_t: 0,
  });

  const held = linger.apply(final);
  if (!held.active) throw new Error("panel hidden during the linger window");
  if (held.battle_t !== 123) {
    throw new Error(`battle_t not frozen: ${held.battle_t}`);
  }
  if (held.kills !== 6 || held.deaths !== 2) {
    throw new Error("final stats changed while lingering");
  }

  // 200 + 15 is still inside the window; one frame later it is over.
  if (!linger.apply(state({ t: 215, active: false })).active) {
    throw new Error("panel hidden at the last linger frame");
  }
  const expired = linger.apply(state({ t: 216, active: false }));
  if (expired.active) throw new Error("panel still visible after the window");
  if (linger.lingering) throw new Error("expired window was not cleared");
});

Deno.test("post-match linger set to 0 hides the panel immediately", () => {
  const linger = new PostMatchLinger(0);
  endedBattle(linger, 200);
  if (linger.lingering) throw new Error("zero seconds opened a window");

  const final = state({ t: 201, active: false, battle_t: 0 });
  const applied = linger.apply(final);
  if (applied.active) throw new Error("zero seconds still held the panel");
  if (applied.battle_t !== 0) {
    throw new Error("zero seconds rewrote the final state");
  }
});

Deno.test("post-match linger is reset by a new battle within the window", () => {
  const linger = new PostMatchLinger(15);
  endedBattle(linger, 200);
  if (!linger.apply(state({ t: 205, active: false })).active) {
    throw new Error("expected the previous panel to linger");
  }

  // A new battle starts before the countdown ends.
  linger.startBattle();
  if (linger.lingering) throw new Error("new battle kept the old window");

  const fresh = state({
    t: 206,
    battle_id: 2,
    active: true,
    kills: 0,
    deaths: 0,
    team_kills: 0,
    team_deaths: 0,
    battle_t: 2,
  });
  const applied = linger.apply(fresh);
  if (!applied.active) throw new Error("new battle was hidden");
  if (applied.battle_id !== 2) throw new Error("new battle id lost");
  if (applied.kills !== 0 || applied.team_kills !== 0) {
    throw new Error("previous battle stats leaked into the new battle");
  }
  if (applied.battle_t !== 2) throw new Error("new battle time overwritten");
});

Deno.test("post-match linger ignores a stale battle id and updates live", () => {
  const linger = new PostMatchLinger(15);
  endedBattle(linger, 200);

  // A state from a different battle must not inherit the old hold.
  const other = linger.apply(state({ t: 205, battle_id: 9, active: false }));
  if (other.active) throw new Error("stale battle was held open");
  if (linger.lingering) {
    throw new Error("stale battle did not clear the window");
  }

  // Changing the duration mid-window takes effect immediately.
  endedBattle(linger, 300);
  linger.setSeconds(2);
  if (linger.apply(state({ t: 303, active: false })).active) {
    throw new Error("shortened window did not expire");
  }
});

Deno.test("post-match linger drops a pending hold when disabled", () => {
  const linger = new PostMatchLinger(15);
  endedBattle(linger, 200);
  if (!linger.lingering) throw new Error("expected a pending window");

  linger.setSeconds(0);
  if (linger.lingering) throw new Error("setting 0 kept the pending window");
  if (linger.apply(state({ t: 201, active: false })).active) {
    throw new Error("setting 0 still held the panel");
  }
});
