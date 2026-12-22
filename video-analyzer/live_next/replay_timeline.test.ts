import { assertEquals } from "../../dev_deps.ts";
import type { PipelineEvent } from "./pipeline.ts";
import { ReplayTimeline } from "./replay_timeline.ts";

function hit(
  t: number,
  battle: number,
  type: "kill" | "assist",
): Extract<PipelineEvent, { victim_id: number }> {
  return {
    type,
    t,
    session_id: battle,
    battle_id: battle,
    kills: 1,
    marker: type,
    victim: "private name",
    victim_id: 5,
    victim_meaning: "private translation",
  };
}

Deno.test("replay names require this file's translation setting, even for late results", () => {
  const index = new ReplayTimeline();
  index.advance(1, [hit(1, 1, "kill")]);
  assertEquals(
    index.rename({
      battle_id: 1,
      id: 5,
      victim: "ねこ",
      meaning: "小猫",
      merged: [],
    }),
    null,
  );
  assertEquals(index.snapshot().events, [
    { id: 1, kind: "kill", t: 1, battle: 1 },
  ]);
});

Deno.test("replay translation patches all matching kills, never another battle or a prior snapshot", () => {
  const index = new ReplayTimeline(0, Infinity, { names: true });
  const original = {
    ...hit(1, 1, "kill"),
    victim: "ねこ",
    victim_meaning: null,
  };
  index.advance(5, [
    original,
    { ...original, t: 2, victim_id: 6 },
    hit(3, 1, "assist"),
    { ...original, t: 4, battle_id: 2 },
  ]);
  const before = index.snapshot();
  assertEquals(before.events.map((e) => e.label), [
    "ねこ",
    "ねこ",
    undefined,
    "ねこ",
  ]);
  index.finish("complete");
  const update = {
    battle_id: 1,
    id: 5,
    victim: "ねこ",
    meaning: " 小猫\n",
    merged: [6],
  };
  const delta = index.rename(update);
  assertEquals(delta, {
    type: "timeline",
    replace: false,
    status: "complete",
    start: 0,
    through: 5,
    events: [
      { id: 1, kind: "kill", t: 1, battle: 1, label: "ねこ · 小猫" },
      { id: 2, kind: "kill", t: 2, battle: 1, label: "ねこ · 小猫" },
    ],
  });
  assertEquals(index.rename(update), null);
  assertEquals(before.events[0].label, "ねこ");
  assertEquals(index.snapshot().events, [
    ...delta!.events,
    ...before.events.slice(2),
  ]);
});

Deno.test("a name received before the frame applies to its kill without exposing the identity id", () => {
  const index = new ReplayTimeline(0, Infinity, { names: true });
  assertEquals(
    index.rename({
      battle_id: 1,
      id: 5,
      victim: "いぬ",
      meaning: "小狗",
      merged: [],
    }),
    null,
  );
  assertEquals(index.advance(4, [hit(4, 1, "kill")])?.events, [
    { id: 1, kind: "kill", t: 4, battle: 1, label: "いぬ · 小狗" },
  ]);
});

Deno.test("replay snapshots span battles and use source timestamps, not arrival time", () => {
  const index = new ReplayTimeline(60);
  assertEquals(index.snapshot(), {
    type: "timeline",
    replace: true,
    status: "analyzing",
    start: 60,
    through: 60,
    events: [],
  });
  const first = index.advance(67, [
    { type: "session_start", t: 62.5, session_id: 1, battle_id: 1 },
    hit(66.7, 1, "kill"),
    hit(66.7, 1, "kill"),
  ], 0);
  assertEquals(first?.replace, false);
  assertEquals(first?.events, [
    { id: 1, kind: "session_start", battle: 1, t: 62.5 },
    { id: 2, kind: "kill", battle: 1, t: 66.7 },
    { id: 3, kind: "kill", battle: 1, t: 66.7 },
  ]);
  const second = index.advance(68, [
    hit(65.3, 1, "assist"),
    {
      type: "death",
      t: 67.2,
      session_id: 1,
      battle_id: 1,
      episode_id: 2,
      deaths: 1,
      confidence: 1,
      killer: "private opponent",
    },
    { type: "death_end", t: 67.4, session_id: 1, episode_id: 2, duration: 0.2 },
    {
      type: "session_end",
      t: 67.8,
      session_id: 1,
      battle_id: 1,
      kills: 2,
      deaths: 1,
    },
    { type: "session_start", t: 68, session_id: 2, battle_id: 2 },
  ], 20);
  assertEquals(second?.events, [
    { id: 4, kind: "assist", battle: 1, t: 65.3 },
    { id: 5, kind: "death", battle: 1, t: 67.2 },
    { id: 6, kind: "session_end", battle: 1, t: 67.8 },
    { id: 7, kind: "session_start", battle: 2, t: 68 },
  ]);
  const mid = index.snapshot();
  index.advance(70, [hit(69.8, 2, "kill")], 210);
  assertEquals(mid.events.length, 7);
  assertEquals(index.finish("complete"), {
    type: "timeline",
    status: "complete",
    replace: false,
    start: 60,
    through: 70,
    events: [],
  });
  assertEquals(index.snapshot(), {
    type: "timeline",
    status: "complete",
    replace: true,
    start: 60,
    through: 70,
    events: [...mid.events, { id: 8, kind: "kill", battle: 2, t: 69.8 }],
  });
});

Deno.test("skip non-personal HUD messages and coalesce progress without delaying events", () => {
  const index = new ReplayTimeline();
  assertEquals(index.advance(0, [], 0)?.through, 0);
  assertEquals(
    index.advance(0.1, [
      { type: "special_used", t: 0.1, side: "enemy", battle_id: 1, slot: 7 },
      { type: "wipeout", t: 0.1, side: "enemy", battle_id: 1, battle_t: 0.1 },
    ], 50),
    null,
  );
  assertEquals(index.progress.through, 0.1);
  assertEquals(index.advance(0.2, [], 250)?.events, []);
  assertEquals(index.advance(0.3, [hit(0.25, 1, "kill")], 260)?.events, [
    { id: 1, kind: "kill", battle: 1, t: 0.25 },
  ]);
  index.advance(0, [], 270);
  assertEquals(index.snapshot().through, 0.3);
});

Deno.test("a failed scan preserves its partial results for a later viewer", () => {
  const index = new ReplayTimeline(13);
  index.advance(14, [hit(12, 1, "kill"), hit(13.7, 1, "kill")]);
  assertEquals(index.finish("error")?.status, "error");
  assertEquals(index.finish("complete"), null);
  assertEquals(index.snapshot(), {
    type: "timeline",
    replace: true,
    status: "error",
    start: 13,
    through: 14,
    events: [{ id: 1, kind: "kill", battle: 1, t: 13.7 }],
  });
});

Deno.test("legacy ffmpeg loop indexes the first pass once even with --start", () => {
  const index = new ReplayTimeline(25, 30);
  index.advance(28, [hit(27, 1, "kill")]);
  assertEquals(index.advance(30, [hit(30, 2, "kill")])?.status, "complete");
  assertEquals(index.advance(57, [hit(57, 2, "kill")]), null);
  assertEquals(index.snapshot().events, [
    { id: 1, kind: "kill", t: 27, battle: 1 },
  ]);
  assertEquals(index.progress.through, 30);
});
