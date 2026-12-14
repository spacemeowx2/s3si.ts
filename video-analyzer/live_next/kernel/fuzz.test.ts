/**
 * The property-based gate for the recognition kernel.
 *
 * `deno task test` runs the 1 000+ stream corpus; `runFuzz()` is also imported
 * by `scripts/live-next-evidence.ts` so the R2 workbench renders the exact same
 * pass count and any minimal counterexample.  The corpus is seeded, so a red
 * build reproduces byte-for-byte.
 */
import { assert, assertEquals } from "../../../dev_deps.ts";
import {
  checkStream,
  formatFuzzReport,
  FUZZ_CATEGORIES,
  FUZZ_INVARIANTS,
  generateStream,
  runFuzz,
  shrinkFrames,
} from "./fuzz.ts";
import { createMatchKernel } from "./kernel.ts";
import type { FrameObservation } from "./observation.ts";

function framesFor(category: (typeof FUZZ_CATEGORIES)[number], index = 0) {
  return generateStream(20261214, index, category, 120);
}

Deno.test("fuzz: 1,200 adversarial streams satisfy every invariant", () => {
  const report = runFuzz({
    seed: 20261214,
    streams: 1200,
    framesPerStream: 120,
    shrink: true,
    now: () => performance.now(),
  });
  console.log(formatFuzzReport(report));
  assertEquals(report.failed, 0, report.failures[0]?.message);
  assertEquals(
    report.frames > 100_000,
    true,
    "corpus should exceed 100k frames",
  );
  assert(report.timing.msPerFrame > 0, "timing must be measured");
  assert(
    report.timing.framesPerSecond > 1_000,
    "the pure kernel should replay far faster than real time",
  );
});

Deno.test("fuzz: every category and invariant is exercised", () => {
  const report = runFuzz({
    seed: 7,
    streams: FUZZ_CATEGORIES.length * 4,
    framesPerStream: 80,
    shrink: false,
    now: () => performance.now(),
  });
  for (const category of FUZZ_CATEGORIES) {
    assert(
      report.categories[category].streams > 0,
      `category ${category} never generated`,
    );
    assert(
      report.categories[category].frames > 0,
      `category ${category} produced no frames`,
    );
  }
  assertEquals(
    report.invariants.map((item) => item.id),
    [...FUZZ_INVARIANTS],
  );
  for (const invariant of report.invariants) {
    assert(invariant.checks > 0, `${invariant.id} never checked`);
  }
});

Deno.test("fuzz: generated streams are deterministic", () => {
  for (const category of FUZZ_CATEGORIES) {
    assertEquals(
      JSON.stringify(framesFor(category, 3)),
      JSON.stringify(framesFor(category, 3)),
      `${category} is not reproducible`,
    );
  }
});

Deno.test("fuzz: a badge flicker counts once, not twice", () => {
  const frames = framesFor("badge-flicker", 0);
  assertEquals(checkStream(frames, "badge-flicker"), null);
  const kernel = createMatchKernel();
  let assists = 0;
  for (const frame of frames) {
    assists += kernel.step(frame).events.filter((event) =>
      event.type === "assist"
    ).length;
  }
  assists +=
    kernel.finish().events.filter((event) => event.type === "assist").length;
  assertEquals(assists, 1, "one badge must not create two assists");
});

Deno.test("fuzz: coordinate scaling does not change the decision", () => {
  const frames = framesFor("resolution-scale", 2);
  const scale = (width: number, height: number): FrameObservation[] =>
    frames.map((frame) => ({ ...frame, markers: { width, height } }));
  const count = (input: FrameObservation[]): number => {
    const kernel = createMatchKernel();
    let assists = 0;
    for (const frame of input) {
      assists += kernel.step(frame).events.filter((event) =>
        event.type === "assist"
      ).length;
    }
    return assists;
  };
  assertEquals(count(scale(640, 360)), count(scale(1280, 720)));
});

Deno.test("fuzz: NaN and a 0x0 marker frame never leak into the output", () => {
  const frames = framesFor("single-frame-noise", 4);
  const kernel = createMatchKernel();
  for (const frame of frames) {
    const result = kernel.step(frame);
    const text = JSON.stringify({ state: result.state, events: result.events });
    assert(!text.includes("NaN"), "a NaN leaked into kernel state");
  }
  const final = kernel.state;
  assert(Number.isFinite(final.playfield));
  assert(Number.isFinite(final.t));
});

Deno.test("fuzz: shrinking returns the shortest reproducing sequence", () => {
  const frames = framesFor("dropped-frames", 5);
  const minimal = shrinkFrames(
    frames,
    "dropped-frames",
    0,
    500,
    // Artificial failure: any sequence with at least three frames "fails".
    (candidate) => candidate.length >= 3,
  );
  assertEquals(minimal.length, 3);
});

Deno.test("fuzz: replay is deterministic (no clock, no randomness)", () => {
  const frames = framesFor("fast-scene-switch", 6);
  const run = () => {
    const kernel = createMatchKernel();
    const events = [];
    for (const frame of frames) events.push(...kernel.step(frame).events);
    events.push(...kernel.finish().events);
    return JSON.stringify(events);
  };
  assertEquals(run(), run());
});
