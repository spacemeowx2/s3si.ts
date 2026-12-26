import { assertEquals } from "../../dev_deps.ts";
import { resolveAssistAsync } from "./pipeline.ts";

Deno.test("resolveAssistAsync honors explicit assistAsync overrides", () => {
  assertEquals(resolveAssistAsync({ assistAsync: true }), true);
  assertEquals(
    resolveAssistAsync({
      assistAsync: true,
      file: "match.mp4",
      realtime: false,
    }),
    true,
  );
  assertEquals(
    resolveAssistAsync({ assistAsync: true, file: "match.mp4" }),
    true,
  );
  assertEquals(resolveAssistAsync({ assistAsync: false }), false);
  assertEquals(
    resolveAssistAsync({
      assistAsync: false,
      file: "match.mp4",
      realtime: true,
    }),
    false,
  );
  assertEquals(
    resolveAssistAsync({
      assistAsync: false,
      file: "match.mp4",
      realtime: false,
    }),
    false,
  );
});

Deno.test("resolveAssistAsync enables worker mode for live capture", () => {
  assertEquals(resolveAssistAsync({}), true);
  assertEquals(resolveAssistAsync({ realtime: true }), true);
  assertEquals(resolveAssistAsync({ realtime: false }), true);
});

Deno.test("resolveAssistAsync enables worker mode for realtime file replay and sync for offline file runs", () => {
  // Interactive GUI / server.ts --file <path> (args.realtime defaults to true)
  assertEquals(
    resolveAssistAsync({ file: "recording.mp4", realtime: true }),
    true,
  );
  // Offline evaluation: eval_lomo.ts, run_file.ts, server.ts --no-realtime
  assertEquals(
    resolveAssistAsync({ file: "recording.mp4", realtime: false }),
    false,
  );
  // File mode with omitted realtime stays deterministic/sync
  assertEquals(
    resolveAssistAsync({ file: "recording.mp4", realtime: undefined }),
    false,
  );
});

import { PersonalSlotTracker } from "./team.ts";

function slotHistory() {
  const tr = new PersonalSlotTracker();
  const up = () => tr.observe({ slots: [..."AAAA"] });
  const down = (t: number, ...slots: number[]) => {
    tr.observe({
      slots: [0, 1, 2, 3].map((i) => slots.includes(i) ? "D" : "A"),
      edges: slots.map((slot) => ({
        t,
        slot,
        team: "self" as const,
        personal: false,
      })),
    });
  };
  up();
  return { tr, up, down };
}

Deno.test("finish: two uniquely correlated deaths identify the player and preserve the actual edge time", () => {
  const { tr, up, down } = slotHistory();
  down(10, 2);
  tr.confirm(11);
  up();
  down(20, 2);
  tr.confirm(21);
  up();
  assertEquals(tr.player, 2);
  down(31, 1);
  assertEquals(tr.finish(32), null);
  up();
  down(42, 2);
  assertEquals(tr.finish(44), 42);
  assertEquals(tr.finish(45), null);
});

Deno.test("finish: a stale, tied or repeated death cannot identify a player", () => {
  const { tr, up, down } = slotHistory();
  down(10, 1);
  tr.confirm(11);
  tr.confirm(12);
  tr.confirm(20);
  assertEquals(tr.player, null);
  up();
  down(25, 1);
  tr.confirm(33);
  assertEquals(tr.player, null);
  const tied = slotHistory();
  for (const t of [10, 20]) {
    tied.down(t, 0, 1);
    tied.tr.confirm(t + 1);
    tied.up();
  }
  tied.down(30, 0);
  assertEquals(tied.tr.finish(31), null);
});

Deno.test("finish: require a recent uncounted edge and an icon still down", () => {
  for (const at of [23.5, 31]) {
    const { tr, up, down } = slotHistory();
    for (const t of [10, 20]) {
      down(t, 3);
      tr.confirm(t + 1);
      up();
    }
    down(at, 3);
    assertEquals(tr.finish(at === 31 ? 38 : 24), null);
    up();
    assertEquals(tr.finish(at + 1), null);
  }
});
