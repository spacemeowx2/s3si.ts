import { assert, assertEquals } from "../../dev_deps.ts";
import type { VsHistoryDetail } from "../types.ts";
import {
  evalTruth,
  labelsSample,
  liveEvents,
  splatnetDetail,
} from "./fixtures.ts";
import {
  observationFromLiveEvents,
  observationFromScannerLabels,
} from "./local.ts";
import { truthFromEvalTruth, truthFromSplatnet } from "./normalize.ts";
import { runDiff } from "./pipeline.ts";
import { MemoryFs } from "./test_fs.ts";
import type { TruthBattle } from "./types.ts";

const OUT = "/out";

Deno.test("a full run writes diffs, corrections and the report", async () => {
  const now = new Date("2026-12-01T00:00:00.000Z");
  const truth = truthFromEvalTruth(evalTruth, now);
  const local = observationFromLiveEvents(
    "2026-11-29_07-04-37",
    liveEvents,
    "2026-11-28T23:04:37.000Z",
  );

  const fs = new MemoryFs();
  const result = await runDiff({
    truths: [truth],
    locals: [local],
    outDir: OUT,
    fs,
    now,
    truthSources: ["eval-truth"],
    localSources: ["live_next"],
  });

  assertEquals(result.diffs.length, 1);
  assertEquals(result.diffs[0].truth_battle_id, "2026-11-29_07-04-37");
  assertEquals(result.diffs[0].verdict, "needs_review");

  const deaths = result.diffs[0].fields.find((field) =>
    field.field === "self.deaths"
  )!;
  assertEquals(deaths.local, 2);
  assertEquals(deaths.truth, 7);
  assertEquals(deaths.delta, -5);

  const auto = result.corrections.filter((sample) =>
    sample.confidence === "auto"
  );
  assert(auto.length > 0, "expected at least one auto correction");
  assert(
    auto.every((sample) => sample.action !== "replace"),
    "an auto correction must never replace a value",
  );
  const replace = result.corrections.filter((sample) =>
    sample.action === "replace"
  );
  assert(replace.length > 0);
  assert(replace.every((sample) => sample.confidence === "needs_review"));

  const report = fs.files.get(`${OUT}/REPORT.md`) ?? "";
  assert(report.includes("## 2. Per-match diff"), report.slice(0, 400));
  assert(report.includes("needs_review"));
  const index = fs.files.get(`${OUT}/diffs/index.jsonl`) ?? "";
  assert(index.includes("2026-11-29_07-04-37"));
  const corrections = fs.files.get(`${OUT}/corrections.jsonl`) ?? "";
  assert(corrections.includes('"confidence":"needs_review"'));
});

Deno.test("re-running with the same clock is byte-identical", async () => {
  const now = new Date("2026-12-01T00:00:00.000Z");
  const truth = truthFromEvalTruth(evalTruth, now);
  const local = observationFromLiveEvents(
    "2026-11-29_07-04-37",
    liveEvents,
    "2026-11-28T23:04:37.000Z",
  );

  const fs = new MemoryFs();
  await runDiff({ truths: [truth], locals: [local], outDir: OUT, fs, now });
  const first = fs.files.get(`${OUT}/REPORT.md`);
  await runDiff({ truths: [truth], locals: [local], outDir: OUT, fs, now });
  const second = fs.files.get(`${OUT}/REPORT.md`);
  assertEquals(second, first);
});

Deno.test("two equal candidates leave the pairing ambiguous and untouched", async () => {
  const now = new Date("2026-12-01T00:00:00.000Z");
  const base = {
    source: "splatnet3" as const,
    played_at: "2026-11-28T23:04:37.000Z",
    fetched_at: now.toISOString(),
    duration_s: 296,
    mode: "REGULAR",
    rule: null,
    stage: null,
    stage_id: null,
    weapon: null,
    weapon_id: null,
    outcome: "LOSE" as const,
    knockout: null,
    self: null,
    teams: [],
    scores: { self: null, enemy: null, turf_self: null },
    replay_code: null,
    death_times: null,
  };
  const truths: TruthBattle[] = [
    { ...base, battle_id: "b1" },
    { ...base, battle_id: "b2" },
  ];
  const local = observationFromLiveEvents(
    "unrelated",
    liveEvents,
    "2026-11-28T23:04:37.000Z",
  );

  const fs = new MemoryFs();
  const result = await runDiff({
    truths,
    locals: [local],
    outDir: OUT,
    fs,
    now,
  });
  assertEquals(result.diffs[0].verdict, "ambiguous");
  assertEquals(result.diffs[0].fields, []);
  assertEquals(result.corrections, []);
});

Deno.test("scanner labels pair by clock and compare the results table", async () => {
  const now = new Date("2026-12-01T00:00:00.000Z");
  const detail = splatnetDetail as unknown as VsHistoryDetail;
  const truth = truthFromSplatnet(detail, now);
  // Same arena as the scanner labels, so the clock pairing can be checked
  // without a stage mismatch polluting the result.
  const sameArena = {
    ...truth,
    stage: "Undertow Spillway",
    stage_id: "3",
  };
  const local = observationFromScannerLabels(
    "recording-1",
    labelsSample,
    "2026-11-28T23:04:37.000Z",
  );

  const fs = new MemoryFs();
  const result = await runDiff({
    truths: [sameArena],
    locals: [local],
    outDir: OUT,
    fs,
    now,
  });
  const diff = result.diffs[0];
  assertEquals(diff.alignment.status, "matched");
  assertEquals(diff.alignment.battle_id, truth.battle_id);
  const ka = diff.fields.find((field) =>
    field.field === "self.kills_plus_assists"
  )!;
  assertEquals(ka.local, 4);
  assertEquals(ka.truth, 7);
  assertEquals(ka.status, "mismatch");
  assertEquals(ka.delta, -3);
  const stage = diff.fields.find((field) => field.field === "stage")!;
  assertEquals(stage.status, "match");
  assertEquals(diff.verdict, "needs_review");
});
