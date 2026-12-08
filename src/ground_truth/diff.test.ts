import { assert, assertEquals } from "../../dev_deps.ts";
import { diffMatch, matchTimes } from "./diff.ts";
import type { AlignResult, LocalObservation, TruthBattle } from "./types.ts";

const ALIGNED: AlignResult = {
  status: "matched",
  battle_id: "b1",
  score: 6,
  seconds: 0,
  reasons: ["start within 0s"],
  candidates: [],
};

function truth(extra: Partial<TruthBattle> = {}): TruthBattle {
  return {
    battle_id: "b1",
    source: "splatnet3",
    played_at: "2026-11-28T23:04:37.000Z",
    fetched_at: "2026-12-01T00:00:00.000Z",
    duration_s: 296,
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
    match_id: "m1",
    source: "scanner-labels",
    started_at: "2026-11-28T23:04:37.000Z",
    duration_s: 296,
    mode: null,
    rule: "AREA",
    stage: "竹野原",
    stage_id: "21",
    weapon: null,
    weapon_id: "47",
    outcome: "LOSE",
    self: {
      kills: null,
      deaths: 8,
      assists: null,
      ka: 7,
      specials: 5,
      paint: 1400,
    },
    events: { kills: [], deaths: [], specials: [], special_deaths: [] },
    teams: [],
    ...extra,
  };
}

function field(diff: ReturnType<typeof diffMatch>, name: string) {
  return diff.fields.find((entry) => entry.field === name)!;
}

Deno.test("stage and weapon compare by id, not by localized name", () => {
  const diff = diffMatch(local(), truth(), ALIGNED);
  assertEquals(field(diff, "stage").status, "match");
  assertEquals(field(diff, "weapon").status, "match");
  assertEquals(field(diff, "rule").status, "match");
});

Deno.test("a value the local pipeline never emits is a gap, not an error", () => {
  const diff = diffMatch(local(), truth(), ALIGNED);
  const kills = field(diff, "self.kills");
  assertEquals(kills.status, "local_missing");
  assertEquals(kills.local, null);
  assertEquals(kills.truth, 6);
  assert(diff.verdict === "confirmed", diff.verdict);
});

Deno.test("a real disagreement needs review and carries the delta", () => {
  const diff = diffMatch(
    local({
      self: {
        kills: null,
        deaths: 5,
        assists: null,
        ka: 4,
        specials: 3,
        paint: 861,
      },
    }),
    truth(),
    ALIGNED,
  );
  const deaths = field(diff, "self.deaths");
  assertEquals(deaths.status, "mismatch");
  assertEquals(deaths.delta, -3);
  assertEquals(field(diff, "self.specials").status, "mismatch");
  assertEquals(diff.verdict, "needs_review");
});

Deno.test("paint keeps a rounding tolerance; counts do not", () => {
  const diff = diffMatch(
    local({
      self: {
        kills: null,
        deaths: 8,
        assists: null,
        ka: 7,
        specials: 5,
        paint: 1395,
      },
    }),
    truth(),
    ALIGNED,
  );
  assertEquals(field(diff, "self.paint").status, "match");
  assertEquals(field(diff, "self.deaths").status, "match");
});

Deno.test("a truth-only field is truth_missing locally, never zero", () => {
  const diff = diffMatch(local(), truth({ self: null }), ALIGNED);
  assertEquals(field(diff, "self.deaths").status, "truth_missing");
});

Deno.test("a field neither side carries is truth_missing, not fillable", () => {
  const diff = diffMatch(
    local({ mode: null }),
    truth({ mode: null }),
    ALIGNED,
  );
  const mode = field(diff, "mode");
  assertEquals(mode.status, "truth_missing");
  assertEquals(mode.local, null);
  assertEquals(mode.truth, null);
});

Deno.test("equal stage names agree even when the ids come from two namespaces", () => {
  const diff = diffMatch(
    local({ stage: "Undertow Spillway", stage_id: "3" }),
    truth({ stage: "Undertow Spillway", stage_id: "4" }),
    ALIGNED,
  );
  const stage = field(diff, "stage");
  assertEquals(stage.status, "match");
  assertEquals(stage.local, "Undertow Spillway");
  assertEquals(stage.truth, "Undertow Spillway");
});

Deno.test("different stage names stay a mismatch", () => {
  const diff = diffMatch(
    local({ stage: "Undertow Spillway", stage_id: "3" }),
    truth({ stage: "Robo ROM-en", stage_id: "4" }),
    ALIGNED,
  );
  assertEquals(field(diff, "stage").status, "mismatch");
});

Deno.test("metadata agreement alone is not a confirmed pairing", () => {
  const diff = diffMatch(
    local({
      self: {
        kills: null,
        deaths: null,
        assists: null,
        ka: null,
        specials: null,
        paint: null,
      },
    }),
    truth(),
    ALIGNED,
  );
  assertEquals(field(diff, "rule").status, "match");
  assertEquals(diff.verdict, "needs_review");
});

Deno.test("event times are matched one-to-one inside the tolerance", () => {
  const result = matchTimes([130.3, 157.0], [130.0, 157.95, 208.0], 3);
  assertEquals(result.pairs.length, 2);
  assertEquals(result.missed, [2]);
  assertEquals(result.extra, []);
  assertEquals(Math.round(result.pairs[0][2] * 1000) / 1000, 0.3);
});

Deno.test("death timing reports signed and absolute deviation", () => {
  const diff = diffMatch(
    local({
      events: {
        kills: [],
        deaths: [130.3, 158.0],
        specials: [],
        special_deaths: [],
      },
    }),
    truth({
      self: { ...truth().self!, deaths: 2 },
      death_times: [130.0, 157.95],
    }),
    ALIGNED,
  );
  const deaths = diff.events.find((event) => event.kind === "death")!;
  assertEquals(deaths.precision, 1);
  assertEquals(deaths.recall, 1);
  assertEquals(deaths.matched, 2);
  assertEquals(Math.round(deaths.mean_abs_delta_s! * 1000) / 1000, 0.175);
  assertEquals(Math.round(deaths.mean_signed_delta_s! * 1000) / 1000, 0.175);
});

Deno.test("a single-count difference is noise, two counts needs review", () => {
  const one = diffMatch(
    local({
      self: {
        kills: 5,
        deaths: 8,
        assists: null,
        ka: null,
        specials: 5,
        paint: 1400,
      },
    }),
    truth(),
    ALIGNED,
  );
  assertEquals(field(one, "self.kills").status, "mismatch");
  assertEquals(one.verdict, "confirmed");

  const two = diffMatch(
    local({
      self: {
        kills: 4,
        deaths: 8,
        assists: null,
        ka: null,
        specials: 5,
        paint: 1400,
      },
    }),
    truth(),
    ALIGNED,
  );
  assertEquals(two.verdict, "needs_review");
});

Deno.test("an ambiguous pairing is never confirmed", () => {
  const diff = diffMatch(local(), truth(), {
    ...ALIGNED,
    status: "ambiguous",
    battle_id: null,
  });
  assertEquals(diff.verdict, "ambiguous");
  assertEquals(diff.truth_battle_id, "b1");
  assert(diff.notes.some((note) => note.includes("ambiguous")));
});
