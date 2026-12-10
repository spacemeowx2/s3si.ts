import { join } from "node:path";
import { assertEquals } from "../dev_deps.ts";
import { runStaticGuardrails } from "./guardrails.ts";
import {
  checkLiveNextGuardrails,
  collectPixelLines,
} from "./live-next-lint.ts";

async function tempRepo(): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "s3si-live-lint-" });
  await Deno.mkdir(join(root, "video-analyzer", "live_next"), {
    recursive: true,
  });
  return root;
}

Deno.test("live-next lint rejects a new hard-coded 1080p pixel ROI", async () => {
  const root = await tempRepo();
  try {
    await Deno.writeTextFile(
      join(root, "video-analyzer", "live_next", "bad.ts"),
      `export const HOT = { x1: 940, y1: 210, x2: 1200, y2: 300 };\n`,
    );
    const findings = await checkLiveNextGuardrails(root);
    const pixel = findings.filter((f) => f.ruleId === "LIVE-PIXEL-MAGIC");
    assertEquals(pixel.length, 1);
    assertEquals(pixel[0].severity, "error");
    assertEquals(pixel[0].message.includes("940"), true);
    assertEquals(pixel[0].fix.includes("layout.ts"), true);
    assertEquals(pixel[0].fix.includes("detectFeedCards"), true);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("live-next lint rejects a new clipped KILL_PREFIXES fragment", async () => {
  const root = await tempRepo();
  try {
    await Deno.writeTextFile(
      join(root, "video-analyzer", "live_next", "ocr.ts"),
      `const KILL_PREFIXES = ["击倒了", "击倒", "倒了", "到了", "击了"];\n`,
    );
    const findings = await checkLiveNextGuardrails(root);
    const verbs = findings.filter((f) => f.ruleId === "LIVE-TRUNCATED-VERB");
    const errors = verbs.filter((f) => f.severity === "error");
    assertEquals(errors.length, 3);
    assertEquals(
      verbs.map((f) => f.message).some((m) => m.includes("到了")),
      true,
    );
    assertEquals(errors[0].fix.includes("crop"), true);
    // A real shorter verb (a prefix of the fuller form) is accepted.
    assertEquals(
      verbs.some((f) => f.message.includes('"击倒"')),
      false,
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("live-next lint baseline grandfathers only the registered lines", async () => {
  const root = await tempRepo();
  try {
    const file = join(root, "video-analyzer", "live_next", "camera.ts");
    const legacy = `const box = { x1: 878, y1: 34, x2: 1048, y2: 104 };`;
    await Deno.writeTextFile(file, `${legacy}\n`);
    const written = await checkLiveNextGuardrails(root, {
      writeBaseline: true,
    });
    assertEquals(written.length, 0);
    // The registered line still passes...
    assertEquals((await checkLiveNextGuardrails(root)).length, 0);
    // ...but a new literal in the same file does not.
    await Deno.writeTextFile(
      file,
      `${legacy}\nconst added = { x1: 1600, y1: 900, x2: 1800, y2: 1000 };\n`,
    );
    const findings = await checkLiveNextGuardrails(root);
    const pixel = findings.filter((f) => f.ruleId === "LIVE-PIXEL-MAGIC");
    assertEquals(pixel.length, 1);
    assertEquals(pixel[0].line, 2);
    assertEquals(pixel[0].ruleId, "LIVE-PIXEL-MAGIC");
    assertEquals(
      findings.some((f) => f.ruleId === "LIVE-PIXEL-BUDGET"),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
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

Deno.test("the repository live_next code only has grandfathered verb findings", async () => {
  const root = new URL("..", import.meta.url).pathname.replace(
    /^\/([A-Za-z]:)/,
    "$1",
  );
  const findings = await checkLiveNextGuardrails(root);
  assertEquals(
    findings.filter((f) => f.severity === "error"),
    [],
    JSON.stringify(findings.filter((f) => f.severity === "error"), null, 2),
  );
  const pixels = await collectPixelLines(root);
  assertEquals(pixels.length > 0, true);
});
