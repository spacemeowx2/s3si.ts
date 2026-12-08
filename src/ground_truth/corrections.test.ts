import { assert, assertEquals } from "../../dev_deps.ts";
import { correctionsFromDiff, correctionsToJsonl } from "./corrections.ts";
import type { AlignResult, FieldDiff, MatchDiff } from "./types.ts";

const ALIGNED: AlignResult = {
  status: "matched",
  battle_id: "b1",
  score: 6,
  seconds: 0,
  reasons: ["start within 0s"],
  candidates: [],
};

function field(
  name: string,
  local: number | string | null,
  truth: number | string | null,
  status: FieldDiff["status"],
  delta: number | null = null,
): FieldDiff {
  return { field: name, local, truth, delta, status, tolerance: 0 };
}

function diff(
  fields: FieldDiff[],
  verdict: MatchDiff["verdict"] = "confirmed",
): MatchDiff {
  return {
    match_id: "m1",
    truth_battle_id: "b1",
    truth_source: "splatnet3",
    verdict,
    alignment: ALIGNED,
    fields,
    events: [],
    notes: [],
    generated_at: "2026-12-01T00:00:00.000Z",
  };
}

Deno.test("agreement auto-confirms; a truth-only value auto-fills", () => {
  const samples = correctionsFromDiff(
    diff([
      field("self.deaths", 7, 7, "match"),
      field("self.specials", null, 4, "local_missing"),
      field("self.paint", null, 1360, "local_missing"),
    ]),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  assertEquals(samples.length, 3);
  assertEquals(samples[0].action, "confirm");
  assertEquals(samples[0].confidence, "auto");
  assertEquals(samples[1].action, "fill");
  assertEquals(samples[1].confidence, "auto");
});

Deno.test("a disagreement always needs review and carries the delta", () => {
  const samples = correctionsFromDiff(
    diff([
      field("self.deaths", 2, 7, "mismatch", -5),
    ], "needs_review"),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  assertEquals(samples.length, 1);
  assertEquals(samples[0].action, "replace");
  assertEquals(samples[0].confidence, "needs_review");
  assert(samples[0].reason.includes("-5"), samples[0].reason);
});

Deno.test("an ambiguous pairing confirms nothing and reviews every fill", () => {
  const samples = correctionsFromDiff(
    diff(
      [
        field("self.deaths", 7, 7, "match"),
        field("self.specials", null, 4, "local_missing"),
      ],
      "ambiguous",
    ),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  assertEquals(samples.length, 1);
  assertEquals(samples[0].field, "self.specials");
  assertEquals(samples[0].confidence, "needs_review");
});

Deno.test("truth_missing produces no sample", () => {
  const samples = correctionsFromDiff(
    diff([field("mode", "REGULAR", null, "truth_missing")]),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  assertEquals(samples, []);
});

Deno.test("a missing truth value cannot become a fill sample", () => {
  const samples = correctionsFromDiff(
    diff([field("self.paint", null, null, "local_missing")]),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  assertEquals(samples, []);
});

Deno.test("an unverified pairing never auto-fills or confirms", () => {
  const samples = correctionsFromDiff(
    diff([
      field("rule", "AREA", "AREA", "match"),
      field("self.paint", null, 1400, "local_missing"),
    ]),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  assertEquals(samples.length, 1);
  assertEquals(samples[0].field, "self.paint");
  assertEquals(samples[0].action, "fill");
  assertEquals(samples[0].confidence, "needs_review");
});

Deno.test("JSONL output is sorted by match then field", () => {
  const samples = [
    ...correctionsFromDiff(
      { ...diff([field("self.paint", 1, 2, "mismatch", -1)]), match_id: "b" },
      new Date("2026-12-01T00:00:00.000Z"),
    ),
    ...correctionsFromDiff(
      diff([
        field("self.deaths", 1, 2, "mismatch", -1),
        field("self.kills", 1, 2, "mismatch", -1),
      ]),
      new Date("2026-12-01T00:00:00.000Z"),
    ),
  ];
  const lines = correctionsToJsonl(samples).trim().split("\n");
  const parsed = lines.map((line) =>
    JSON.parse(line) as { match_id: string; field: string }
  );
  assertEquals(parsed.map((sample) => `${sample.match_id}:${sample.field}`), [
    "b:self.paint",
    "m1:self.deaths",
    "m1:self.kills",
  ]);
});
