import { assert, assertEquals, fail } from "../../dev_deps.ts";
import {
  assertSplatnetTruth,
  computeAssistRecall,
  computeCombinedKillAssistRecall,
  computeDeathRecall,
  computeKillRecall,
  isScoreboardTruth,
  isSplatnetTruth,
  parseTruthList,
  parseTruthRecord,
  SCOREBOARD_TRUTH,
  type ScoreboardTruth,
  SPLATNET_TRUTH,
  type SplatnetTruth,
  truthRecallSupport,
  type TruthRecord,
  TruthSchemaError,
} from "./truth_schema.ts";

const SPLATNET_ROW = {
  source: SPLATNET_TRUTH,
  video_id: "2026-11-29_07-04-37",
  kills: 12,
  assists: 4,
  deaths: 7,
};

const SCOREBOARD_ROW = {
  source: SCOREBOARD_TRUTH,
  video_id: "2026-11-29_07-04-37",
  k_plus_a: 16,
  deaths: 7,
};

function throwsTruth(
  raw: unknown,
  expectedCode: string,
  label: string,
): void {
  try {
    parseTruthRecord(raw);
    fail(`${label}: expected TruthSchemaError ${expectedCode}`);
  } catch (error) {
    assert(error instanceof TruthSchemaError, label);
    assertEquals(error.code, expectedCode, label);
  }
}

Deno.test("SplatNet truth keeps pure K, A and D independent", () => {
  const truth = parseTruthRecord(SPLATNET_ROW);
  assert(isSplatnetTruth(truth));
  assertEquals(truth.kills, 12);
  assertEquals(truth.assists, 4);
  assertEquals(truth.deaths, 7);
  assertEquals(truthRecallSupport(truth), {
    kill: true,
    assist: true,
    death: true,
    combined_kills_assists: true,
    reason: "SplatNet exposes independent pure K, A and D columns.",
  });
});

Deno.test("scoreboard truth only exposes K+A and D", () => {
  const truth = parseTruthRecord(SCOREBOARD_ROW);
  assert(isScoreboardTruth(truth));
  assertEquals(truth.k_plus_a, 16);
  assertEquals(truth.deaths, 7);
  assertEquals(truthRecallSupport(truth).kill, false);
  assertEquals(truthRecallSupport(truth).assist, false);
  assertEquals(truthRecallSupport(truth).death, true);
  assertEquals(truthRecallSupport(truth).combined_kills_assists, true);
});

Deno.test("scoreboard fields can never masquerade as pure K or A", () => {
  throwsTruth(
    { ...SCOREBOARD_ROW, kills: 16 },
    "MIXED_TRUTH_SOURCE",
    "scoreboard with kills",
  );
  throwsTruth(
    { ...SCOREBOARD_ROW, assists: 16 },
    "MIXED_TRUTH_SOURCE",
    "scoreboard with assists",
  );
  // Even null advertises a column the result screen does not have.
  throwsTruth(
    { ...SCOREBOARD_ROW, assists: null },
    "MIXED_TRUTH_SOURCE",
    "scoreboard with null assists",
  );
});

Deno.test("truth rows need an explicit source and complete columns", () => {
  throwsTruth(
    { video_id: "m1", kills: 1, assists: 1, deaths: 1 },
    "MISSING_SOURCE",
    "ambiguous row",
  );
  throwsTruth(
    { source: SPLATNET_TRUTH, video_id: "m1", kills: 1, deaths: 1 },
    "MISSING_FIELD",
    "missing assists",
  );
  throwsTruth(
    {
      source: SPLATNET_TRUTH,
      video_id: "m1",
      kills: 1,
      assists: 1,
      deaths: 1,
      k_plus_a: 2,
    },
    "MIXED_TRUTH_SOURCE",
    "splatnet with k_plus_a",
  );
  throwsTruth(
    { ...SPLATNET_ROW, kills: -1 },
    "INVALID_COUNT",
    "negative kills",
  );
  throwsTruth(
    { ...SCOREBOARD_ROW, k_plus_a: 3.5 },
    "INVALID_COUNT",
    "fractional K+A",
  );
  throwsTruth(
    { ...SPLATNET_ROW, video_id: "" },
    "MISSING_VIDEO_ID",
    "empty video id",
  );
});

Deno.test("recall helpers use the right truth columns", () => {
  const splatnet = parseTruthRecord(SPLATNET_ROW) as SplatnetTruth;
  assertEquals(computeKillRecall(splatnet, 9), 0.75);
  assertEquals(computeAssistRecall(splatnet, 2), 0.5);
  assertEquals(computeDeathRecall(splatnet, 7), 1);

  const scoreboard = parseTruthRecord(SCOREBOARD_ROW) as ScoreboardTruth;
  assertEquals(computeDeathRecall(scoreboard, 6), 6 / 7);
  assertEquals(computeCombinedKillAssistRecall(scoreboard, 12), 0.75);

  const unknown = parseTruthRecord({
    ...SPLATNET_ROW,
    kills: null,
    assists: null,
    deaths: null,
  }) as SplatnetTruth;
  assertEquals(computeKillRecall(unknown, 1), null);
  assertEquals(computeDeathRecall(unknown, 1), null);
});

Deno.test("runtime guard rejects scoreboard rows used as pure truth", () => {
  const scoreboard = parseTruthRecord(SCOREBOARD_ROW);
  try {
    assertSplatnetTruth(scoreboard);
    fail("expected scoreboard truth to be rejected");
  } catch (error) {
    assert(error instanceof TruthSchemaError);
    assertEquals(error.code, "SCOREBOARD_NOT_PURE_TRUTH");
  }
});

Deno.test("type system rejects scoreboard rows in pure K/A recall", () => {
  const truth: TruthRecord = parseTruthRecord(SCOREBOARD_ROW);
  const never = false as boolean;
  if (never) {
    // @ts-expect-error scoreboard_truth has no pure kill column.
    computeKillRecall(truth, 3);
    // @ts-expect-error scoreboard_truth has no pure assist column.
    computeAssistRecall(truth, 3);
    const mixed: ScoreboardTruth = {
      source: SCOREBOARD_TRUTH,
      video_id: "m1",
      k_plus_a: 4,
      deaths: 1,
      // @ts-expect-error a scoreboard row must not declare an assists column.
      assists: 1,
    };
    assertEquals(mixed, mixed);
  }
});

Deno.test("truth lists support arrays and { truths } documents", () => {
  const list = parseTruthList([SPLATNET_ROW, SCOREBOARD_ROW]);
  assertEquals(list.length, 2);
  assertEquals(list[0].source, SPLATNET_TRUTH);
  assertEquals(list[1].source, SCOREBOARD_TRUTH);
  assertEquals(
    parseTruthList({ truths: [SPLATNET_ROW] }).length,
    1,
  );
});
