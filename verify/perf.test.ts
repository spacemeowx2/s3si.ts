import { assert, assertEquals } from "../dev_deps.ts";
import {
  FRAME_COUNT,
  PAIR_ROUNDS,
  PERF_THRESHOLDS,
  perFrameMsFor,
  type PerfRole,
  type PerfSample,
  planPerfRounds,
  runPerfSession,
  SAMPLE_RUNS,
  WARMUP_RUNS,
} from "./perf.ts";
import { evaluatePerformance } from "./risk.ts";

const BASE_SAMPLE: PerfSample = {
  durationMs: 10,
  memoryMb: 50,
  binaryBytes: 906_511,
  frames: FRAME_COUNT,
  perFrameMs: perFrameMsFor(10, FRAME_COUNT),
};

Deno.test("perf: thresholds and sample weight stay at the fail-closed policy", () => {
  assertEquals(PERF_THRESHOLDS, {
    durationPct: 15,
    memoryPct: 20,
    binaryPct: 2,
  });
  assert(FRAME_COUNT >= 3_000);
  assert(WARMUP_RUNS >= 2);
  assert(SAMPLE_RUNS >= 3);
  assert(PAIR_ROUNDS >= 5);
  assert(perFrameMsFor(12, FRAME_COUNT) > 0);
  assertEquals(perFrameMsFor(12, 30_000), 0.0004);
});

Deno.test("perf: paired scheduler alternates order and prepares before any sampling", async () => {
  const plan = planPerfRounds({ paired: true, rounds: PAIR_ROUNDS });
  assertEquals(plan.length, PAIR_ROUNDS);
  for (let i = 0; i < plan.length; i++) {
    assertEquals(
      plan[i].order,
      i % 2 === 0 ? ["base", "current"] : ["current", "base"],
    );
  }
  assertEquals(planPerfRounds({ paired: false }).map((r) => r.order), [
    ["current"],
  ]);

  const events: string[] = [];
  const seen: PerfRole[] = [];
  const result = await runPerfSession({
    currentDir: "/tmp/perf-current",
    baseDir: "/tmp/perf-base",
    prepare: ({ currentDir, baseDir }) => {
      events.push(`prepare:${currentDir}:${baseDir}`);
    },
    measure: (_dir, { round, role }) => {
      events.push(`measure:${role}:${round}`);
      seen.push(role);
      return role === "base" ? BASE_SAMPLE : { ...BASE_SAMPLE };
    },
  });

  assertEquals(events[0], "prepare:/tmp/perf-current:/tmp/perf-base");
  assertEquals(events.filter((e) => e.startsWith("prepare:")).length, 1);
  assertEquals(events.slice(1).every((e) => e.startsWith("measure:")), true);
  assertEquals(
    events.slice(1),
    plan.flatMap((round) =>
      round.order.map((role) => `measure:${role}:${round.round}`)
    ),
  );
  assertEquals(seen.filter((role) => role === "base").length, PAIR_ROUNDS);
  assertEquals(seen.filter((role) => role === "current").length, PAIR_ROUNDS);
  assertEquals(result.rounds, PAIR_ROUNDS);
  assertEquals(result.order, plan.map((round) => round.order));
  assertEquals(result.measurements.length, PAIR_ROUNDS * 2);
});

Deno.test("perf: symmetric same-code noise and monotonic drift still pass the 15% gate", async () => {
  // The same code measured with a monotonic drift across the 12 child runs:
  // alternating order gives each role the same median position, so the
  // symmetric schedule must not blame one side for runner warm-up drift.
  let call = 0;
  const result = await runPerfSession({
    currentDir: "/tmp/perf-current",
    baseDir: "/tmp/perf-base",
    prepare: () => {},
    measure: () => {
      const index = call++;
      const durationMs = Math.round(
        (10 + index * 0.4 + (index % 2 === 0 ? 0.05 : -0.05)) * 100,
      ) / 100;
      return {
        durationMs,
        memoryMb: Math.round((50 + index * 0.1) * 10) / 10,
        binaryBytes: 906_511,
        frames: FRAME_COUNT,
        perFrameMs: perFrameMsFor(durationMs, FRAME_COUNT),
      };
    },
  });
  const verdict = evaluatePerformance({
    measured: true,
    baseline: result.baseline,
    current: result.current,
    thresholds: PERF_THRESHOLDS,
  });
  assertEquals(result.baseline?.durationMs, 12.2);
  assertEquals(result.current.durationMs, 12.2);
  assertEquals(verdict.verdict, "pass");
  assertEquals(verdict.regressions, []);

  // Several fixed symmetric round-noise patterns (same version) must stay
  // pass under the unchanged policy.
  for (const noise of [0, 0.02, -0.03, 0.05]) {
    const settled = await runPerfSession({
      currentDir: "same",
      baseDir: "same",
      prepare: () => {},
      measure: (_dir, { round }) => {
        const durationMs = Math.round(
          (10 + (round % 2 === 0 ? noise : -noise)) * 100,
        ) / 100;
        return {
          ...BASE_SAMPLE,
          durationMs,
          perFrameMs: perFrameMsFor(durationMs, FRAME_COUNT),
        };
      },
    });
    const checked = evaluatePerformance({
      measured: true,
      baseline: settled.baseline,
      current: settled.current,
      thresholds: PERF_THRESHOLDS,
    });
    assertEquals(checked.verdict, "pass");
    assertEquals(checked.regressions, []);
  }
});

Deno.test("perf: a real regression above 15% is still rejected by the same gate", async () => {
  for (const slower of [1.2, 1.3]) {
    const result = await runPerfSession({
      currentDir: "changed",
      baseDir: "base",
      prepare: () => {},
      measure: (_dir, { role }) => ({
        ...BASE_SAMPLE,
        durationMs: role === "base" ? 10 : 10 * slower,
      }),
    });
    const verdict = evaluatePerformance({
      measured: true,
      baseline: result.baseline,
      current: result.current,
      thresholds: PERF_THRESHOLDS,
    });
    assertEquals(verdict.verdict, "fail");
    const message = verdict.regressions.join("; ");
    assert(message.includes("duration regressed"));
    assert(message.includes("limit 15%"));
    assert(message.includes(
      `(${result.baseline?.durationMs} -> ${result.current.durationMs},`,
    ));
  }
});
