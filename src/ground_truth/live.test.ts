import { assert, assertEquals } from "../../dev_deps.ts";
import { liveAlign, LiveAligner } from "./live.ts";
import { MemoryFs } from "./test_fs.ts";
import type { LocalObservation, TruthBattle } from "./types.ts";

function truth(id: string, durationS: number): TruthBattle {
  return {
    battle_id: id,
    source: "splatnet3",
    played_at: "2026-12-08T10:00:00.000Z",
    fetched_at: "2026-12-08T10:06:00.000Z",
    duration_s: durationS,
    mode: "REGULAR",
    rule: "AREA",
    stage: "Robo ROM-en",
    stage_id: "21",
    weapon: "Custom Splattershot Jr.",
    weapon_id: "47",
    outcome: "WIN",
    knockout: null,
    self: {
      kills: 6,
      deaths: 4,
      assists: 1,
      ka: 7,
      specials: 3,
      paint: 1200,
    },
    teams: [],
    scores: { self: 100, enemy: 40, turf_self: null },
    replay_code: null,
    death_times: null,
  };
}

function local(durationS: number | null): LocalObservation {
  return {
    match_id: "live-session-1",
    source: "live_next",
    started_at: null,
    duration_s: durationS,
    mode: null,
    rule: null,
    stage: null,
    stage_id: null,
    weapon: null,
    weapon_id: null,
    outcome: "UNKNOWN",
    self: {
      kills: 5,
      deaths: 4,
      assists: 1,
      ka: null,
      specials: null,
      paint: null,
    },
    events: {
      kills: [10, 40, 60, 80, 100],
      deaths: [20, 50, 70, 95],
      specials: [],
      special_deaths: [],
    },
    teams: [],
  };
}

const OUT = "/live";
const CLOCK = () => new Date("2026-12-08T10:06:00.000Z");

function readJson(fs: MemoryFs, path: string): Record<string, unknown> {
  const text = fs.files.get(path);
  if (text == null) throw new Error(`missing ${path}`);
  return JSON.parse(text) as Record<string, unknown>;
}

Deno.test("a live session is paired by duration when there is no clock", () => {
  const result = liveAlign(local(300), truth("b1", 296));
  assertEquals(result.status, "matched");
  assertEquals(result.battle_id, "b1");
  assert(result.reasons[0].includes("duration delta"));
});

Deno.test("a grossly different duration is ambiguous, never forced", () => {
  const result = liveAlign(local(120), truth("b1", 296));
  assertEquals(result.status, "ambiguous");
  assertEquals(result.battle_id, null);
});

Deno.test("an unknown duration is ambiguous", () => {
  const result = liveAlign(local(null), truth("b1", 296));
  assertEquals(result.status, "ambiguous");
});

Deno.test("the off switch is a hard stop", async () => {
  const fs = new MemoryFs();
  let fetched = 0;
  const aligner = new LiveAligner({
    fetchTruths: () => {
      fetched++;
      return Promise.resolve([truth("b1", 296)]);
    },
    readLocal: () => Promise.resolve(local(296)),
    outDir: OUT,
    fs,
    enabled: false,
    now: CLOCK,
  });
  const result = await aligner.pollOnce();
  assertEquals(result.skipped_reason, "disabled");
  assertEquals(fetched, 0);
  assertEquals(fs.files.has(`${OUT}/live-state.json`), false);
});

Deno.test("new truth is queued once, then de-duplicated", async () => {
  const fs = new MemoryFs();
  const aligner = new LiveAligner({
    fetchTruths: () => Promise.resolve([truth("b1", 296)]),
    readLocal: () => Promise.resolve(local(296)),
    outDir: OUT,
    fs,
    now: CLOCK,
  });

  const first = await aligner.pollOnce();
  assertEquals(first.queued, 1);
  assert(first.error == null);

  const diff = readJson(fs, `${OUT}/diffs/live-session-1.json`) as {
    verdict: string;
    fields: unknown[];
  };
  // Five kills vs six is inside the ±1 noise band, so it stays confirmed.
  assertEquals(diff.verdict, "confirmed");
  assert(diff.fields.length > 0);

  const index = fs.files.get(`${OUT}/diffs/index.jsonl`) ?? "";
  assertEquals(index.trim().split("\n").length, 1);

  const second = await aligner.pollOnce();
  assertEquals(second.new_truths, 0);
  assertEquals(second.queued, 0);
  assertEquals(fs.files.get(`${OUT}/diffs/index.jsonl`), index);

  const state = readJson(fs, `${OUT}/live-state.json`);
  assertEquals(state.processed, ["b1"]);
});

Deno.test("an ambiguous live pairing queues no auto correction", async () => {
  const fs = new MemoryFs();
  const aligner = new LiveAligner({
    fetchTruths: () => Promise.resolve([truth("b1", 296)]),
    readLocal: () => Promise.resolve(local(90)),
    outDir: OUT,
    fs,
    now: CLOCK,
  });
  const result = await aligner.pollOnce();
  assertEquals(result.queued, 1);
  const diff = readJson(fs, `${OUT}/diffs/live-session-1.json`) as {
    verdict: string;
    fields: unknown[];
  };
  assertEquals(diff.verdict, "ambiguous");
  assertEquals(diff.fields, []);
  assertEquals(fs.files.has(`${OUT}/corrections.jsonl`), false);
});

Deno.test("a truth fetch failure is recorded, not thrown", async () => {
  const fs = new MemoryFs();
  const aligner = new LiveAligner({
    fetchTruths: () => Promise.reject(new Error("splatnet is down")),
    readLocal: () => Promise.resolve(local(296)),
    outDir: OUT,
    fs,
    now: CLOCK,
  });
  const result = await aligner.pollOnce();
  assertEquals(result.error, "splatnet is down");
  const state = readJson(fs, `${OUT}/live-state.json`);
  assertEquals(state.last_error, "splatnet is down");
});

Deno.test("run() with once returns after a single poll", async () => {
  const fs = new MemoryFs();
  const aligner = new LiveAligner({
    fetchTruths: () => Promise.resolve([truth("b1", 296)]),
    readLocal: () => Promise.resolve(local(296)),
    outDir: OUT,
    fs,
    once: true,
    now: CLOCK,
  });
  const controller = new AbortController();
  await aligner.run(controller.signal);
  const state = readJson(fs, `${OUT}/live-state.json`);
  assertEquals(state.processed, ["b1"]);
});
