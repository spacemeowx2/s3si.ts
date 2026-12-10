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
