import { join, resolve } from "node:path";
import { assertEquals } from "../dev_deps.ts";
import {
  diffReplayResults,
  loadTrace,
  replayFrames,
} from "../video-analyzer/live_next/replay.ts";
import {
  type BaselineProbePayload,
  normaliseProbe,
} from "./live-next-baseline.ts";

const REPO = resolve(import.meta.dirname!, "..");
const FIXTURES = [
  "video-analyzer/live_next/fixtures/assist_trace.json",
  "video-analyzer/live_next/fixtures/kernel_observations.json",
];
const REQUIRED_SCENARIOS = ["pause-then-assist", "map-pause-badge"];

Deno.test("baseline probe replays through the baseline kernel with zero false diffs", async () => {
  const scenarios: Array<{ id: string; frames: unknown[] }> = [];
  for (const fixture of FIXTURES) {
    const loaded = await loadTrace(join(REPO, fixture));
    for (const scenario of loaded.scenarios) {
      scenarios.push({ id: scenario.id, frames: scenario.frames });
    }
  }

  const temp = await Deno.makeTempDir({ prefix: "s3si-baseline-probe-" });
  try {
    const framesPath = join(temp, "frames.json");
    await Deno.writeTextFile(framesPath, JSON.stringify({ scenarios }));
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        join(REPO, "scripts", "live-next-baseline-probe.ts"),
        "--root",
        REPO,
        "--frames",
        framesPath,
        "--json",
      ],
      cwd: REPO,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(output.stderr);
    assertEquals(output.success, true, stderr);
    const stdout = new TextDecoder().decode(output.stdout);
    const payload = JSON.parse(
      stdout.trim().split("\n").at(-1) ?? "{}",
    ) as BaselineProbePayload;
    assertEquals(payload.scenarios.length, scenarios.length);

    const byId = new Map(
      payload.scenarios.map((scenario) => [scenario.trace, scenario]),
    );
    for (const id of REQUIRED_SCENARIOS) {
      assertEquals(byId.has(id), true, `missing scenario ${id}`);
    }

    for (const scenario of scenarios) {
      const baseline = byId.get(scenario.id);
      if (!baseline) throw new Error(`missing baseline for ${scenario.id}`);
      assertEquals(
        baseline.legacy,
        false,
        `${scenario.id} must use the baseline kernel replay`,
      );
      const current = replayFrames(
        scenario.frames as Parameters<typeof replayFrames>[0],
        scenario.id,
        { samples: 3 },
      );
      const normalised = normaliseProbe(baseline);
      const diff = diffReplayResults(normalised, current);
      assertEquals(diff.eventsAdded, [], `${scenario.id} added events`);
      assertEquals(diff.eventsRemoved, [], `${scenario.id} removed events`);
      assertEquals(diff.eventsMoved, [], `${scenario.id} moved events`);
      assertEquals(
        diff.trackDivergence,
        [],
        `${scenario.id} state divergence`,
      );
      assertEquals(diff.identical, true, `${scenario.id} diff not identical`);
      // normaliseProbe must preserve the baseline's complete state, not only
      // the four legacy summary fields.
      assertEquals(normalised.final, current.final);
      assertEquals(normalised.transitions, current.transitions);
    }
  } finally {
    await Deno.remove(temp, { recursive: true }).catch(() => undefined);
  }
});
