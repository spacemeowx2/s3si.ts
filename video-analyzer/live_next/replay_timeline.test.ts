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
    { id: 6, kind: "death_end", battle: 1, t: 67.4 },
    { id: 7, kind: "session_end", battle: 1, t: 67.8 },
    { id: 8, kind: "session_start", battle: 2, t: 68 },
  ]);
  const mid = index.snapshot();
  index.advance(70, [hit(69.8, 2, "kill")], 210);
  assertEquals(mid.events.length, 8);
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
    events: [...mid.events, { id: 9, kind: "kill", battle: 2, t: 69.8 }],
  });
});

Deno.test("tactical events expose only team and HUD slot, using media time even for wipeouts", () => {
  const index = new ReplayTimeline(60);
  const ally = { battle_id: 2, side: "self", slot: 3 } as const;
  const foe = { battle_id: 2, side: "enemy", slot: 0 } as const;
  const patch = index.advance(72, [
    { ...ally, type: "special_ready", t: 65 },
    { ...foe, type: "special_used", t: 69 },
    { ...ally, type: "death_with_special", t: 70, is_self: true },
    { ...foe, type: "death_with_special", t: 71, is_self: false },
    { ...foe, type: "wipeout", t: 72, battle_t: 10 },
    { ...ally, type: "wipeout", t: 72.5, battle_t: 10.5 },
  ]);
  assertEquals(patch?.events, [
    { id: 1, kind: "special_ready", battle: 2, t: 65, side: "self", slot: 3 },
    { id: 2, kind: "special_used", battle: 2, t: 69, side: "enemy", slot: 0 },
    {
      id: 3,
      kind: "death_with_special",
      battle: 2,
      t: 70,
      side: "self",
      slot: 3,
      is_self: true,
    },
    {
      id: 4,
      kind: "death_with_special",
      battle: 2,
      t: 71,
      side: "enemy",
      slot: 0,
      is_self: false,
    },
    { id: 5, kind: "wipeout", battle: 2, t: 72, side: "enemy" },
    { id: 6, kind: "wipeout", battle: 2, t: 72.5, side: "self" },
  ]);
  assertEquals(patch?.through, 72.5);
  index.advance(72.2, [hit(68, 2, "assist")]);
  assertEquals(index.progress.through, 72.5);
  assertEquals(index.snapshot().events.slice(0, 6), patch?.events);
});

Deno.test("death_end closes the matching episode even when session_end was emitted first", () => {
  const index = new ReplayTimeline();
  const death = {
    type: "death",
    t: 7,
    session_id: 32,
    battle_id: 4,
    episode_id: 2,
    deaths: 1,
    confidence: 1,
    killer: "private opponent",
  } as const;
  const end = {
    type: "death_end",
    t: 9,
    session_id: 32,
    episode_id: 2,
    duration: 2,
  } as const;
  index.advance(7, [death]);
  const closed = index.advance(9, [
    { ...end, session_id: null },
    { ...end, session_id: 31 },
    { ...end, episode_id: 1 },
    { ...end, t: 6 },
    { ...death, episode_id: -1, t: 9 },
    {
      type: "session_end",
      t: 9,
      session_id: 32,
      battle_id: 4,
      kills: 0,
      deaths: 2,
    },
    end,
    end,
  ]);
  assertEquals(closed?.events, [
    { id: 2, kind: "death", battle: 4, t: 9 },
    { id: 3, kind: "session_end", battle: 4, t: 9 },
    { id: 4, kind: "death_end", battle: 4, t: 9 },
  ]);
  index.advance(12, [
    { type: "session_start", t: 10, session_id: 33, battle_id: 5 },
    { ...death, battle_id: 5, session_id: 33, t: 11 },
  ]);
  assertEquals(
    index.advance(13, [
      { ...end, t: 13 },
      { ...end, t: 13, session_id: 33 },
    ])?.events,
    [{ id: 7, kind: "death_end", battle: 5, t: 13 }],
  );
});

Deno.test("invalid or out-of-range times never advance the seekable frontier", () => {
  const index = new ReplayTimeline(20, 40);
  const events = [NaN, -Infinity, Infinity, 19, 40, 100].map((t) =>
    hit(t, 1, "kill")
  );
  assertEquals(index.advance(23, [...events, hit(24, 1, "kill")])?.events, [
    { id: 1, kind: "kill", battle: 1, t: 24 },
  ]);
  assertEquals(index.progress.through, 24);
  assertEquals(index.advance(NaN, [hit(25, 1, "kill")]), null);
  assertEquals(index.snapshot().through, 24);
});

Deno.test("coalesce progress without delaying valid events or exposing invalid slots", () => {
  const index = new ReplayTimeline();
  assertEquals(index.advance(0, [], 0)?.through, 0);
  assertEquals(
    index.advance(0.1, [
      { type: "special_used", t: 0.1, side: "enemy", battle_id: 1, slot: 7 },
      { type: "special_ready", t: 0.1, side: "self", battle_id: 1, slot: -1 },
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

Deno.test("explicit duration limits seekable time on progress, reconnect and completion", () => {
  const index = new ReplayTimeline(60, Infinity, {
    names: false,
    duration: 15,
  });
  assertEquals(index.advance(68, [hit(67, 1, "kill")])?.limit, 75);
  assertEquals(index.snapshot().limit, 75);
  assertEquals(index.finish("complete")?.limit, 75);
  const loop = new ReplayTimeline(60, 70, { names: false, duration: 15 });
  assertEquals(loop.snapshot().limit, 70);
});
