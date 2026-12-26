/**
 * Kernel unit tests: the state chart is code, the replay is faithful.
 *
 * These are the cheap invariants that keep the seam honest:
 *
 *   - every graph threshold equals the constant the machine actually uses;
 *   - a changed threshold / added / removed edge is visible to the differ;
 *   - replaying the checked-in assist trace through `MatchKernel` produces the
 *     same end-to-end result as the direct `AssistEventMachine` trace test.
 */
import { assert, assertEquals } from "../../../dev_deps.ts";
import { fileURLToPath } from "node:url";
import {
  buildStateGraphFromThresholds,
  CURRENT_THRESHOLDS,
  diffKernelStateGraphs,
  KERNEL_STATE_GRAPH,
} from "./graph.ts";
import { createMatchKernel } from "./kernel.ts";
import { loadTrace, replayFrames } from "../replay.ts";
import { CARD_MIN_FRAMES, CARD_RELEASE_SECONDS } from "../kill_feed.ts";
import { DEATH_CONFIRM_FRAMES, SESSION_LOSS_SECONDS } from "../temporal.ts";
import { EPISODE_MAX_GAP_SECONDS } from "../assist_episodes.ts";
import { ENEMY_DEATH_PAIR_SECONDS } from "../enemy_death_gate.ts";
import { L2_DEFAULT_WINDOW_SECONDS } from "../two_stage_gate.ts";

Deno.test("graph: thresholds are the live constants, not a copy", () => {
  const thresholds = KERNEL_STATE_GRAPH.thresholds;
  assertEquals(thresholds.sessionConfirmFrames, 2);
  assertEquals(thresholds.sessionLossSeconds, SESSION_LOSS_SECONDS);
  assertEquals(thresholds.deathConfirmFrames, DEATH_CONFIRM_FRAMES);
  assertEquals(thresholds.cardMinFrames, CARD_MIN_FRAMES);
  assertEquals(thresholds.cardReleaseSeconds, CARD_RELEASE_SECONDS);
  assertEquals(thresholds.episodeMaxGapSeconds, EPISODE_MAX_GAP_SECONDS);
  assertEquals(thresholds.enemyDeathPairSeconds, ENEMY_DEATH_PAIR_SECONDS);
  assertEquals(thresholds.l2WindowSeconds, L2_DEFAULT_WINDOW_SECONDS);
  assertEquals(
    JSON.stringify(buildStateGraphFromThresholds(CURRENT_THRESHOLDS)),
    JSON.stringify(KERNEL_STATE_GRAPH),
  );
});

Deno.test("graph: every edge cites a threshold that exists", () => {
  const keys = new Set(Object.keys(CURRENT_THRESHOLDS));
  for (const edge of KERNEL_STATE_GRAPH.edges) {
    if (!edge.threshold) continue;
    assert(
      keys.has(edge.threshold.name),
      `${edge.id} cites ${edge.threshold.name}`,
    );
    assertEquals(edge.threshold.value, CURRENT_THRESHOLDS[edge.threshold.name]);
  }
});

Deno.test("graph: diff reports threshold, added and removed edges", () => {
  const baseline = buildStateGraphFromThresholds({
    ...CURRENT_THRESHOLDS,
    sessionLossSeconds: 2.5,
  });
  const added = buildStateGraphFromThresholds(CURRENT_THRESHOLDS);
  added.edges = added.edges.filter((edge) => edge.id !== "screen.respawn-gone");
  added.edges.push({
    id: "screen.demo-new-edge",
    machine: "screen",
    from: "live",
    to: "idle",
    condition: "a demonstration edge",
  });
  const diff = diffKernelStateGraphs(baseline, added);
  assertEquals(diff.identical, false);
  assert(
    diff.changedEdges.some((change) => change.id === "screen.hud-loss-release"),
  );
  const changed = diff.changedEdges.find((change) =>
    change.id === "screen.hud-loss-release"
  );
  assertEquals(changed?.oldValue, 2.5);
  assertEquals(changed?.newValue, SESSION_LOSS_SECONDS);
  assert(
    diff.addedEdges.some((change) => change.id === "screen.demo-new-edge"),
  );
  assert(
    diff.removedEdges.some((change) => change.id === "screen.respawn-gone"),
  );
});

Deno.test("graph: an identical graph diffs to nothing", () => {
  const diff = diffKernelStateGraphs(
    buildStateGraphFromThresholds(CURRENT_THRESHOLDS),
    KERNEL_STATE_GRAPH,
  );
  assertEquals(diff.identical, true);
  assertEquals(diff.summary.changed, 0);
});

Deno.test("kernel: the assist trace keeps its end-to-end result", async () => {
  const trace = await loadTrace(
    fileURLToPath(new URL("../fixtures/assist_trace.json", import.meta.url)),
  );
  const expected = new Map([
    ["plain-assist", 1],
    ["pause-then-assist", 1],
    ["long-badge", 1],
    ["interleaved-pair", 2],
    ["empty-frame-gaps", 1],
    ["static-hud", 1],
  ]);
  const kernel = createMatchKernel();
  for (const scenario of trace.scenarios) {
    const result = replayFrames(scenario.frames, scenario.id, {
      samples: 1,
    });
    assertEquals(
      result.counters.assists,
      expected.get(scenario.id),
      scenario.id,
    );
    assertEquals(result.final.assist_pending, 0, `${scenario.id}: pending`);
  }
  assertEquals(kernel.state.assists, 0);
});

Deno.test("kernel: replay is deterministic and returns transitions", async () => {
  const trace = await loadTrace(
    fileURLToPath(
      new URL("../fixtures/kernel_observations.json", import.meta.url),
    ),
  );
  const scenario = trace.scenarios[0];
  const a = replayFrames(scenario.frames, scenario.id, { samples: 1 });
  const b = replayFrames(scenario.frames, scenario.id, { samples: 1 });
  assertEquals(JSON.stringify(a.events), JSON.stringify(b.events));
  assertEquals(JSON.stringify(a.transitions), JSON.stringify(b.transitions));
  assert(a.transitions.some((entry) => entry.machine === "screen"));
  assert(a.track.length > 0);
  for (const event of a.events) {
    assert(event.key.length > 0, `${event.type} has no identity key`);
    assert(Number.isFinite(event.emittedAt));
  }
});

Deno.test("kernel: provisional icon records a sampling window without an enemy death", async () => {
  const trace = await loadTrace(
    fileURLToPath(
      new URL("../fixtures/kernel_observations.json", import.meta.url),
    ),
  );
  const frame = trace.scenarios.flatMap((s) => s.frames).find((f) =>
    f.screen.scene === "playfield"
  )!;
  const kernel = createMatchKernel();
  const step = kernel.step({
    ...frame,
    assists: [],
    assistEvaluated: true,
    probeAssist: true,
  });
  assertEquals(step.state.l2_open, true);
  assertEquals(step.state.enemy_deaths, 0);
  assertEquals(step.state.assists, 0);
});
