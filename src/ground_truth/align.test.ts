import { assert, assertEquals } from "../../dev_deps.ts";
import { alignLocalMatch, type AlignOptions } from "./align.ts";
import type { LocalObservation, TruthBattle } from "./types.ts";

function truth(
  id: string,
  playedAt: string,
  extra: Partial<TruthBattle> = {},
): TruthBattle {
  return {
    battle_id: id,
    source: "splatnet3",
    played_at: playedAt,
    fetched_at: "2026-12-01T00:00:00.000Z",
    duration_s: 300,
    mode: "REGULAR",
    rule: "AREA",
    stage: "Robo ROM-en",
    stage_id: "21",
    weapon: "Custom Splattershot Jr.",
    weapon_id: "47",
    outcome: "LOSE",
    knockout: null,
    self: {
      kills: 6,
      deaths: 8,
      assists: 1,
      ka: 7,
      specials: 5,
      paint: 1400,
    },
    teams: [],
    scores: { self: 40, enemy: 41, turf_self: 42.5 },
    replay_code: null,
    death_times: null,
    ...extra,
  };
}

function local(extra: Partial<LocalObservation> = {}): LocalObservation {
  return {
    match_id: "2026-11-29_07-04-37",
    source: "live_next",
    started_at: "2026-11-28T23:04:37.000Z",
    duration_s: 296,
    mode: null,
    rule: null,
    stage: null,
    stage_id: null,
    weapon: null,
    weapon_id: null,
    outcome: "UNKNOWN",
    self: { kills: 6, deaths: 8, assists: 1, ka: 7, specials: 5, paint: 1400 },
    events: { kills: [], deaths: [], specials: [], special_deaths: [] },
    teams: [],
    ...extra,
  };
}

Deno.test("an explicit match id wins without scoring", () => {
  const result = alignLocalMatch(local(), [
    truth("other", "2026-11-28T23:04:37.000Z"),
    truth("2026-11-29_07-04-37", ""),
  ]);
  assertEquals(result.status, "matched");
  assertEquals(result.battle_id, "2026-11-29_07-04-37");
  assertEquals(result.reasons, ["explicit match id"]);
});

Deno.test("start time inside the window pairs the battle", () => {
  const result = alignLocalMatch(local(), [
    truth("b1", "2026-11-28T23:04:10.000Z"),
    truth("b2", "2026-11-29T01:00:00.000Z"),
  ]);
  assertEquals(result.status, "matched");
  assertEquals(result.battle_id, "b1");
  assert(result.reasons.some((reason) => reason.startsWith("start within")));
});

Deno.test("a localized stage name does not disqualify a clock match", () => {
  const result = alignLocalMatch(
    local({ stage: "竹野原", stage_id: null, rule: "AREA" }),
    [truth("b1", "2026-11-28T23:04:37.000Z", { stage: "Robo ROM-en" })],
  );
  assertEquals(result.status, "matched");
  assertEquals(result.battle_id, "b1");
});

Deno.test("contradicting canonical rules with no clock is unmatched", () => {
  const result = alignLocalMatch(
    local({ started_at: null, rule: "CLAM", stage: null, stage_id: null }),
    [truth("b1", "2026-11-28T23:04:37.000Z", { rule: "AREA" })],
  );
  assertEquals(result.status, "unmatched");
});

Deno.test("two equally good candidates are ambiguous, not guessed", () => {
  const options: AlignOptions = {
    window_s: 900,
    hard_window_s: 21600,
    ambiguity_margin: 0,
  };
  const result = alignLocalMatch(local(), [
    truth("b1", "2026-11-28T23:04:37.000Z"),
    truth("b2", "2026-11-28T23:04:37.000Z"),
  ], options);
  assertEquals(result.status, "ambiguous");
  assertEquals(result.battle_id, null);
  assertEquals(result.candidates.length, 2);
});

Deno.test("a battle hours away is rejected even with the same stage", () => {
  const result = alignLocalMatch(local(), [
    truth("b1", "2026-11-29T09:00:00.000Z"),
  ]);
  assertEquals(result.status, "unmatched");
});
