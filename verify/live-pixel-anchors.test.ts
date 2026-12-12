import { join } from "node:path";
import { assertEquals } from "../dev_deps.ts";
import {
  auditPixelAnchorSource,
  checkLivePixelAnchors,
  runStaticGuardrails,
} from "./guardrails.ts";

const FILE = "video-analyzer/live_next/feed_tracker.ts";

Deno.test("pixel anchor guard rejects bare global y/x anchors", () => {
  const findings = auditPixelAnchorSource(
    FILE,
    [
      "const CARD_BASE_YC = 225;",
      "export const SLOT_Y: number = 290;",
      "const SLOT_X1 = 704;",
    ].join("\n"),
  );
  assertEquals(findings.length, 3);
  assertEquals(findings.map((finding) => finding.ruleId), [
    "LIVE-PIXEL-ANCHOR",
    "LIVE-PIXEL-ANCHOR",
    "LIVE-PIXEL-ANCHOR",
  ]);
  assertEquals(findings.every((finding) => finding.severity === "error"), true);
  assertEquals(findings[0].message.includes("CARD_BASE_YC = 225"), true);
  assertEquals(findings[0].fix.includes("layout.ts"), true);
  assertEquals(findings[1].line, 2);
});

Deno.test("pixel anchor guard rejects a bare anchor array", () => {
  const findings = auditPixelAnchorSource(
    FILE,
    "const SLOT_Y = [225, 290, 355];\n",
  );
  assertEquals(findings.length, 1);
  assertEquals(findings[0].message.includes("[225, 290, 355]"), true);
});

Deno.test("pixel anchor guard accepts frame-relative and normalized geometry", () => {
  const findings = auditPixelAnchorSource(
    FILE,
    [
      "const CARD_BASE_YC = Math.round(frame.height * 0.21);",
      "const SLOT_Y = feed.height / 3;",
      "const SLOT_Y = row.y1 + FEED_CARD_PITCH;",
      "const SLOT_Y = layout.offset.dy + 225;",
      "const CARD_BASE_YC = height * 0.19;",
      "const SLOT_Y_RATIO = 0.225;",
    ].join("\n"),
  );
  assertEquals(findings, []);
});

Deno.test("pixel anchor guard exempts reference resolution and small padding", () => {
  const findings = auditPixelAnchorSource(
    FILE,
    [
      "const REF_W = 1920;",
      "const REF_H = 1080;",
      "const ICON_LEFT = 8;",
      "const CARD_PAD_Y = 12;",
    ].join("\n"),
  );
  assertEquals(findings, []);
});

Deno.test("pixel anchor guard ignores test files and the frozen legacy list", () => {
  assertEquals(
    auditPixelAnchorSource(
      "video-analyzer/live_next/feed_cards.test.ts",
      "const SLOT_Y = 225;\n",
    ),
    [],
  );
  assertEquals(
    auditPixelAnchorSource(
      "video-analyzer/live_next/camera.ts",
      "const RULE_X = 700;\n",
    ),
    [],
  );
  // A *new* anchor in a grandfathered file is still an error.
  assertEquals(
    auditPixelAnchorSource(
      "video-analyzer/live_next/camera.ts",
      "const CARD_BASE_YC = 225;\n",
    ).length,
    1,
  );
});

Deno.test("pixel anchor guard is wired into the static report", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-pixel-anchor-" });
  try {
    await Deno.mkdir(join(root, "video-analyzer", "live_next"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(root, "video-analyzer", "live_next", "bad_tracker.ts"),
      "export const CARD_BASE_YC = 225;\n",
    );
    const findings = await checkLivePixelAnchors(root);
    assertEquals(findings.length, 1);
    assertEquals(findings[0].ruleId, "LIVE-PIXEL-ANCHOR");
    const report = await runStaticGuardrails(root, { skipCommands: true });
    assertEquals(
      report.findings.some((finding) => finding.ruleId === "LIVE-PIXEL-ANCHOR"),
      true,
    );
    assertEquals(report.status, "fail");
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("the repository has no un-grandfathered pixel anchors", async () => {
  const root = new URL("..", import.meta.url).pathname.replace(
    /^\/([A-Za-z]:)/,
    "$1",
  );
  const errors = (await checkLivePixelAnchors(root)).filter((finding) =>
    finding.severity === "error"
  );
  assertEquals(errors, []);
});
