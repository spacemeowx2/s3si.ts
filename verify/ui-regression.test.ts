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
import { baselineMode } from "./ui-regression.ts";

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
});
