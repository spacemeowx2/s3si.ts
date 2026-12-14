import { join } from "node:path";
import { assertEquals } from "../dev_deps.ts";
import { runStaticGuardrails } from "./guardrails.ts";
import { checkLiveNextGuardrails } from "./live-next-lint.ts";

async function tempRepo(): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "s3si-live-lint-" });
  await Deno.mkdir(join(root, "video-analyzer", "live_next"), {
    recursive: true,
  });
  return root;
}

Deno.test("live-next lint rejects IO / ONNX / clocks inside the kernel", async () => {
  const root = await tempRepo();
  try {
    const dir = join(root, "video-analyzer", "live_next", "kernel");
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      join(dir, "leaky.ts"),
      `import { readFile } from "node:fs/promises";\n` +
        `import { AssistYoloDetector } from "../assist_yolo.ts";\n` +
        `export function tick(t: number) {\n` +
        `  const now = Date.now();\n` +
        `  const jitter = Math.random();\n` +
        `  Deno.env.get("HOME");\n` +
        `  document.querySelector("#x");\n` +
        `  return readFile(AssistYoloDetector, t, now, jitter);\n` +
        `}\n`,
    );
    const findings = (await checkLiveNextGuardrails(root)).filter((f) =>
      f.ruleId === "LIVE-KERNEL-BOUNDARY"
    );
    // node:fs, assist_yolo, Date.now, Math.random, Deno.*, document., querySelector
    assertEquals(findings.length, 7);
    for (const finding of findings) {
      assertEquals(finding.severity, "error");
      assertEquals(finding.file, "video-analyzer/live_next/kernel/leaky.ts");
      assertEquals(finding.fix.length > 20, true);
    }
    assertEquals(
      findings.some((f) => f.fix.includes("FrameObservation")),
      true,
    );
    assertEquals(
      findings.some((f) =>
        f.fix.includes("obs.t") || f.fix.includes("PlayfieldClock")
      ),
      true,
    );

    // A test file is allowed to use Deno/performance: it is the harness, not
    // the kernel.
    await Deno.writeTextFile(
      join(dir, "leaky.test.ts"),
      `Deno.test("x", () => { performance.now(); Deno.exit(0); });\n`,
    );
    const after = (await checkLiveNextGuardrails(root)).filter((f) =>
      f.ruleId === "LIVE-KERNEL-BOUNDARY"
    );
    assertEquals(after.length, 7);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("live-next lint rejects a new 1080p pixel ROI", async () => {
  const root = await tempRepo();
  try {
    await Deno.writeTextFile(
      join(root, "video-analyzer", "live_next", "bad.ts"),
      `export const HOT = { x1: 940, y1: 210, x2: 1200, y2: 300 };\n`,
    );
    const pixel = (await checkLiveNextGuardrails(root))
      .filter((f) => f.ruleId === "LIVE-PIXEL-MAGIC");
    assertEquals(pixel.length, 1);
    assertEquals(pixel[0].severity, "error");
    assertEquals(pixel[0].fix.includes("layout.ts"), true);
    assertEquals(pixel[0].fix.includes("detectFeedCards"), true);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("live-next lint rejects new clipped KILL_PREFIXES fragments", async () => {
  const root = await tempRepo();
  try {
    await Deno.writeTextFile(
      join(root, "video-analyzer", "live_next", "bad.ts"),
      `const KILL_PREFIXES = ["击倒了", "击倒", "倒了", "到了", "击了"];\n`,
    );
    const verbs = (await checkLiveNextGuardrails(root))
      .filter((f) => f.ruleId === "LIVE-TRUNCATED-VERB");
    assertEquals(verbs.filter((f) => f.severity === "error").length, 3);
    assertEquals(verbs.some((f) => f.message.includes("到了")), true);
    assertEquals(verbs.some((f) => f.message.includes('"击倒"')), false);
    assertEquals(verbs[0].fix.includes("crop"), true);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("live-next lint rejects an assist tick skipped on empty frames", async () => {
  const root = await tempRepo();
  try {
    const file = join(root, "video-analyzer", "live_next", "pipeline.ts");
    const header =
      `class LivePipeline {\n  async #stepAssists(frame: Frame) {\n` +
      `    const now = this.#playfield.at(wallSec(frame.t));\n` +
      `    let detections: YoloDetection[] = [];\n`;
    // The pre-fix shape: a frame without a detection returns before the tick.
    await Deno.writeTextFile(
      file,
      `${header}` +
        `    if (!detections.length) return [];\n` +
        `    const tick = this.#assistEvents.tick({ now, detections });\n` +
        `  }\n}\n`,
    );
    let ticks = (await checkLiveNextGuardrails(root)).filter((f) =>
      f.ruleId === "LIVE-ASSIST-TICK"
    );
    assertEquals(ticks.length, 1);
    assertEquals(ticks[0].severity, "error");
    assertEquals(ticks[0].fix.includes("#assistEvents.tick"), true);

    // The fixed shape: an empty detection list falls through to the tick.
    await Deno.writeTextFile(
      file,
      `${header}` +
        `    const tick = this.#assistEvents.tick({ now, detections });\n` +
        `  }\n}\n`,
    );
    ticks = (await checkLiveNextGuardrails(root)).filter((f) =>
      f.ruleId === "LIVE-ASSIST-TICK"
    );
    assertEquals(ticks.length, 0);

    // Never ticking the state machine is an error too.
    await Deno.writeTextFile(
      file,
      `class LivePipeline {\n` +
        `  async #stepAssists(frame: Frame) {\n` +
        `    await this.#assist?.detect(frame);\n` +
        `  }\n` +
        `}\n`,
    );
    ticks = (await checkLiveNextGuardrails(root)).filter((f) =>
      f.ruleId === "LIVE-ASSIST-TICK"
    );
    assertEquals(ticks.length, 1);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("live-next lint rejects a tick that never reads the playfield clock", async () => {
  const root = await tempRepo();
  try {
    const file = join(root, "video-analyzer", "live_next", "pipeline.ts");
    await Deno.writeTextFile(
      file,
      `class LivePipeline {\n` +
        `  async #stepAssists(frame: Frame) {\n` +
        `    let detections: YoloDetection[] = [];\n` +
        `    const tick = this.#assistEvents.tick({ now: frame.t, detections });\n` +
        `  }\n` +
        `}\n`,
    );
    const ticks = (await checkLiveNextGuardrails(root)).filter((f) =>
      f.ruleId === "LIVE-ASSIST-TICK"
    );
    assertEquals(ticks.length, 1);
    assertEquals(ticks[0].message.includes("playfield clock"), true);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("live-next lint rejects an unbranded playfield clock argument", async () => {
  const root = await tempRepo();
  try {
    const file = join(root, "video-analyzer", "live_next", "pipeline.ts");
    // D2's shape: the clock is paused with the raw analyzer time.
    await Deno.writeTextFile(
      file,
      `class LivePipeline {\n` +
        `  tick(frame: Frame) {\n` +
        `    this.#playfield.pause(frame.t);\n` +
        `  }\n` +
        `}\n`,
    );
    const clocks = (await checkLiveNextGuardrails(root)).filter((f) =>
      f.ruleId === "LIVE-ASSIST-CLOCK"
    );
    assertEquals(clocks.length, 1);
    assertEquals(clocks[0].severity, "error");
    assertEquals(clocks[0].fix.includes("wallSec(frame.t)"), true);

    // The branded form is accepted.
    await Deno.writeTextFile(
      file,
      `class LivePipeline {\n` +
        `  tick(frame: Frame) {\n` +
        `    this.#playfield.pause(wallSec(frame.t));\n` +
        `  }\n` +
        `}\n`,
    );
    assertEquals(
      (await checkLiveNextGuardrails(root)).filter((f) =>
        f.ruleId === "LIVE-ASSIST-CLOCK"
      ).length,
      0,
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("the shipped assist step ticks the tracker on every frame", async () => {
  const root = decodeURIComponent(
    new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
  );
  const ticks = (await checkLiveNextGuardrails(root)).filter((f) =>
    f.ruleId === "LIVE-ASSIST-TICK"
  );
  assertEquals(ticks, []);
});

Deno.test("live-next lint is wired into the static guardrail report", async () => {
  const root = await tempRepo();
  try {
    await Deno.writeTextFile(
      join(root, "video-analyzer", "live_next", "bad.ts"),
      `export const ROI = { x1: 1600, y1: 900, x2: 1800, y2: 1000 };\n`,
    );
    const report = await runStaticGuardrails(root, { skipCommands: true });
    assertEquals(
      report.findings.some((f) => f.ruleId === "LIVE-PIXEL-MAGIC"),
      true,
    );
    assertEquals(report.status, "fail");
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("the repository live_next only has grandfathered verb findings", async () => {
  const root = new URL("..", import.meta.url).pathname.replace(
    /^\/([A-Za-z]:)/,
    "$1",
  );
  const errors = (await checkLiveNextGuardrails(root))
    .filter((f) => f.severity === "error");
  assertEquals(errors, []);
});
