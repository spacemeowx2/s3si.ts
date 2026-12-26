/**
 * Regression tests for the visual-baseline capture rules.
 *
 * The bug this file pins: `captureScenario()` returned `skip` for every
 * `baseline: "optional"` scenario during the `--capture-only` pass over
 * `origin/main`, so the PR comment received no `Before (main)` image and
 * rendered `—` in both the Before and Diff columns ("diff new").
 *
 * The baseline pass must *try* every scenario.  `optional` only degrades a
 * scenario after the capture pass produced no image for it (a genuinely new
 * route/state).
 */
import { assert, assertEquals } from "../dev_deps.ts";
import { join } from "node:path";
import { loadFeatureMap } from "./worktree.ts";
import {
  baselineMode,
  copyVerifySupport,
  nativeBaselinePlan,
} from "./ui-regression.ts";

Deno.test("capture-only never skips an optional scenario", () => {
  assertEquals(
    baselineMode({ baseline: "optional" }, false, true),
    "capture-only",
  );
  assertEquals(
    baselineMode({ baseline: "optional" }, true, true),
    "capture-only",
  );
  assertEquals(baselineMode({}, false, true), "capture-only");
});

Deno.test("optional degrades only when the baseline capture really failed", () => {
  // The scenario exists on main and was captured: compare it.
  assertEquals(
    baselineMode({ baseline: "optional" }, true, false),
    "compare",
  );
  // The baseline pass ran but produced no image: a genuinely new scenario.
  assertEquals(
    baselineMode({ baseline: "optional" }, false, false),
    "new-optional",
  );
  // A required scenario with no baseline is a red gate, never a silent pass.
  assertEquals(baselineMode({}, false, false), "missing");
});

Deno.test("stable main scenarios are not marked optional", async () => {
  const map = JSON.parse(
    await Deno.readTextFile(
      new URL("./feature-map.json", import.meta.url),
    ),
  ) as {
    visualGate: {
      scenarios: Array<{ id: string; baseline?: string }>;
    };
  };
  const stable = [
    "gui.live-recent",
    "gui.live-feedback",
    "gui.live-language",
    "gui.live-capture-drops",
    "gui.live-waiting",
    "gui.live-lagging",
    "gui.live-layout-chart",
    "gui.live-replay",
    "gui.settings-match-data",
    "gui.experience-consent",
    "overlay.classic-chart",
  ];
  const byId = new Map(
    map.visualGate.scenarios.map((scenario) => [scenario.id, scenario]),
  );
  for (const id of stable) {
    const scenario = byId.get(id);
    assert(scenario, `missing scenario ${id}`);
    assertEquals(
      scenario.baseline,
      undefined,
      `${id} exists on origin/main and must not be optional`,
    );
  }
  // Scenarios this repository adds must say so: the base checkout cannot
  // render them, so they are captured without a diff until the next branch.
  assertEquals(
    byId.get("gui.support-logs-dialog")?.baseline,
    "optional",
    "gui.support-logs-dialog is new and must be optional",
  );
});

Deno.test("recording review covers both the native shell and the decoded player", async () => {
  const { visualGate } = await loadFeatureMap();
  assert(visualGate);
  const scenarios = new Map(visualGate.scenarios.map((s) => [s.id, s]));
  const shell = scenarios.get("gui.replay-timeline");
  assertEquals(shell?.kind, "native");
  assertEquals(shell?.state, "live:replay-running");
  for (
    const [id, state, width, height] of [
      ["replay.analyzing", "analyzing", 960, 660],
      ["replay.timeline", "complete", 960, 660],
      ["replay.narrow", "list-narrow", 533, 448],
    ] as const
  ) {
    const player = scenarios.get(id);
    assertEquals(player?.kind, "replay");
    assertEquals(player?.state, state);
    assertEquals(player?.viewport, { width, height });
  }
});

Deno.test("first launch compares the empty profiles pane at three window sizes", async () => {
  const { visualGate } = await loadFeatureMap();
  assert(visualGate);
  for (
    const [id, width, height] of [
      ["gui.first-launch", 1120, 760],
      ["gui.first-launch-min", 880, 600],
      ["gui.first-launch-wide", 1440, 900],
    ] as const
  ) {
    const scenario = visualGate.scenarios.find((s) => s.id === id);
    assert(scenario, `missing scenario ${id}`);
    assertEquals(scenario.kind, "native");
    assertEquals(scenario.featureId, "gui.profiles");
    assertEquals(scenario.state, "profile:empty");
    assertEquals(scenario.viewport, { width, height });
    assert(scenario.baseline !== "optional", `${id} needs a baseline`);
  }
});

Deno.test("a new native scenario is optional, a failed base capture is not", () => {
  const nativeBase = { captureOnly: false, baseNativeUI: true };
  // A fresh install can be rendered even before the base map names it.
  const firstLaunch = {
    ...nativeBase,
    state: "profile:empty",
    baseListsScenario: false,
  };
  assertEquals(
    nativeBaselinePlan({ ...firstLaunch, hasBefore: false }),
    "missing",
  );
  assertEquals(
    nativeBaselinePlan({ ...firstLaunch, hasBefore: true }),
    "compare",
  );
  // The PR adds a state origin/main has never rendered: capture it, do not
  // fail the gate on the missing baseline.
  assertEquals(
    nativeBaselinePlan({
      ...nativeBase,
      hasBefore: false,
      baseListsScenario: false,
    }),
    "new-scenario",
  );
  // origin/main lists the state, so its capture should have produced an image.
  // A missing one means the baseline pass itself broke.
  assertEquals(
    nativeBaselinePlan({
      ...nativeBase,
      hasBefore: false,
      baseListsScenario: true,
    }),
    "missing",
  );
  assertEquals(
    nativeBaselinePlan({
      ...nativeBase,
      hasBefore: true,
      baseListsScenario: true,
    }),
    "compare",
  );
  // A base ref from before the native UI migration has nothing to compare.
  assertEquals(
    nativeBaselinePlan({
      captureOnly: false,
      baseNativeUI: false,
      hasBefore: false,
      baseListsScenario: false,
    }),
    "no-native-ui",
  );
  assertEquals(
    nativeBaselinePlan({
      captureOnly: true,
      baseNativeUI: true,
      hasBefore: false,
      baseListsScenario: true,
    }),
    "captured",
  );
});

Deno.test("the base pass keeps its own feature map", async () => {
  // The base checkout must render the scenarios its own code understands. If
  // the PR's map is copied over it, every newly added scenario turns into an
  // "unknown visual gate state" crash in the baseline pass.
  const root = await Deno.makeTempDir();
  const target = join(root, "pr");
  const base = join(root, "base");
  await Deno.mkdir(join(target, "verify"), { recursive: true });
  await Deno.mkdir(join(base, "verify"), { recursive: true });
  await Deno.writeTextFile(
    join(target, "verify", "feature-map.json"),
    JSON.stringify({ scenarios: ["gui.support-logs-dialog"] }),
  );
  await Deno.writeTextFile(
    join(base, "verify", "feature-map.json"),
    JSON.stringify({ scenarios: ["gui.live-window"] }),
  );
  await Deno.writeTextFile(join(target, "verify", "cli.ts"), "// harness");
  await copyVerifySupport(target, base);
  assertEquals(
    JSON.parse(
      await Deno.readTextFile(join(base, "verify", "feature-map.json")),
    ).scenarios,
    ["gui.live-window"],
  );
  assertEquals(
    await Deno.readTextFile(join(base, "verify", "cli.ts")),
    "// harness",
  );
  // A ref without a map at all still gets the current one.
  await Deno.remove(join(base, "verify", "feature-map.json"));
  await copyVerifySupport(target, base);
  assertEquals(
    JSON.parse(
      await Deno.readTextFile(join(base, "verify", "feature-map.json")),
    ).scenarios,
    ["gui.support-logs-dialog"],
  );
  await Deno.remove(root, { recursive: true });
});
