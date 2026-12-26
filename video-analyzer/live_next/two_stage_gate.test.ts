import { assert, assertEquals } from "../../dev_deps.ts";
import { type EnemyDeath, EnemyDeathGate } from "./enemy_death_gate.ts";
import { MarkerCadence, TwoStageGate } from "./two_stage_gate.ts";
import { normX, normY, playfieldSec } from "./domain_types.ts";

const edge = {
  label: "assist" as const,
  x: normX(.045),
  y: normY(.42),
  score: .82,
  w: .03,
  h: .05,
};

Deno.test("a first edge badge gets one extra real sample without shifting the normal reads", () => {
  const cadence = new MarkerCadence();
  const samples: number[] = [];
  for (const t of [1, 1.04, 1.1, 1.16, 1.2, 1.3, 1.4]) {
    if (!cadence.due(t)) continue;
    samples.push(t);
    cadence.submitted(t);
    cadence.detected(t, [edge]);
  }
  assertEquals(samples, [1, 1.1, 1.2, 1.4]);
});

Deno.test("a late worker result, two badges, a weak hit and a central hit keep normal cadence", () => {
  for (
    const hits of [[], [edge, edge], [{ ...edge, score: .4 }], [{
      ...edge,
      x: normX(.5),
    }]]
  ) {
    const cadence = new MarkerCadence();
    cadence.submitted(1);
    cadence.detected(1, hits);
    assertEquals(cadence.due(1.1), false);
    assertEquals(cadence.due(1.2), true);
    cadence.submitted(1.2);
    cadence.detected(1, [edge]);
    assertEquals(cadence.due(1.3), false);
  }
});

Deno.test("a five Hz source already supplies the next real frame on schedule", () => {
  const cadence = new MarkerCadence();
  cadence.submitted(5);
  cadence.detected(5, [edge]);
  assert(!cadence.due(5));
  assert(cadence.due(5.2));
  cadence.submitted(5.2);
  cadence.detected(5.2, []);
  assert(!cadence.due(5.3));
  assert(cadence.due(5.4));
});

/** The gate is a causal consumer: its inputs are playfield instants. */
function death(t: number, id = 1): EnemyDeath {
  return { id, t: playfieldSec(t), slot: 0, consumedBy: null };
}

Deno.test("two-stage gate: no window means L2 never runs", () => {
  const gate = new TwoStageGate({ windowSeconds: 2 });
  for (let i = 0; i < 10; i++) {
    assertEquals(gate.beginFrame(i * 0.1), false);
  }
  const stats = gate.stats();
  assertEquals(stats.total_frames, 10);
  assertEquals(stats.l2_frames_evaluated, 0);
  assertEquals(stats.l2_frames_skipped, 10);
  assertEquals(stats.skip_ratio, 1);
});

Deno.test("two-stage gate: an enemy death opens exactly its window", () => {
  const gate = new TwoStageGate({ windowSeconds: 2 });
  gate.observeDeaths(5, [death(5)]);
  assertEquals(gate.beginFrame(5), true);
  assertEquals(gate.beginFrame(6.9), true);
  assertEquals(gate.beginFrame(7.01), false);
});

Deno.test("two-stage gate: a kill-feed event opens a window before HUD lag", () => {
  const gate = new TwoStageGate({ windowSeconds: 2 });
  gate.observeKill(10);
  assertEquals(gate.beginFrame(10), true);
  assertEquals(gate.beginFrame(11.5), true);
  assertEquals(gate.beginFrame(12.1), false);
});

Deno.test("two-stage gate: overlapping windows extend instead of duplicating", () => {
  const gate = new TwoStageGate({ windowSeconds: 2 });
  gate.observeDeaths(5, [death(5)]);
  gate.observeDeaths(6, [death(6, 2)]);
  assertEquals(gate.windows.length, 1);
  assertEquals(gate.beginFrame(7.9), true);
  assertEquals(gate.beginFrame(8.1), false);
});

Deno.test("two-stage gate: L1 deaths drive L2 only inside the window", () => {
  const l1 = new EnemyDeathGate();
  const gate = new TwoStageGate({ windowSeconds: 2 });
  const alive = [true, true, true, true];
  let evaluated = 0;
  let total = 0;
  // 100 frames at 10 Hz; the enemy dies at t = 5.0.
  for (let i = 0; i < 100; i++) {
    const t = i * 0.1;
    const slots = t >= 5 && t < 8 ? [false, true, true, true] : alive;
    gate.observeDeaths(t, l1.updateSlots(playfieldSec(t), slots));
    total++;
    if (gate.beginFrame(t)) {
      evaluated++;
      gate.noteEvaluated();
    }
  }
  const stats = gate.stats();
  assertEquals(stats.total_frames, total);
  assertEquals(stats.l2_frames_evaluated, evaluated);
  assertEquals(stats.windows_opened, 1);
  // 2 s window at 10 Hz = 21 frames of 100; the rest are skipped.
  assertEquals(evaluated, 21);
  assertEquals(stats.l2_frames_skipped, 79);
  assertEquals(stats.skip_ratio, 0.79);
  assert(stats.evaluation_ratio < 0.25);
});

Deno.test("two-stage gate: reset clears windows and counters", () => {
  const gate = new TwoStageGate({ windowSeconds: 2 });
  gate.observeKill(1);
  gate.beginFrame(1);
  gate.noteEvaluated();
  assert(gate.stats().l2_frames_evaluated > 0);
  gate.reset();
  const stats = gate.stats();
  assertEquals(stats.total_frames, 0);
  assertEquals(stats.l2_frames_evaluated, 0);
  assertEquals(stats.windows_opened, 0);
  assertEquals(gate.windows.length, 0);
  assertEquals(gate.beginFrame(1), false);
});

Deno.test("provisional icon opens a short sampling window only", () => {
  const gate = new TwoStageGate();
  gate.observePossibleDeath(52.2);
  assertEquals([52.2, 52.4, 52.6, 52.8].map((t) => gate.beginFrame(t)), [
    true,
    true,
    true,
    false,
  ]);
  gate.observePossibleDeath(60);
  gate.observeDeaths(60.2, [death(60.2)]);
  assertEquals(gate.beginFrame(62), true);
  gate.reset();
  assertEquals(gate.beginFrame(62), false);
});
