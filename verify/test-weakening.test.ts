import { join } from "node:path";
import { assertEquals } from "../dev_deps.ts";
import {
  analyzeTestFile,
  analyzeTestWeakening,
  collectTestWeakening,
  summarizeTestWeakening,
  type TestFileDiff,
} from "./test-weakening.ts";
import { runCmd } from "./worktree.ts";

const PATH = "video-analyzer/live_next/feed_cards.test.ts";

function diff(before: string, after: string): TestFileDiff {
  return { path: PATH, before, after };
}

Deno.test("test-weakening guard flags deleted assertions", () => {
  const findings = analyzeTestFile(diff(
    `Deno.test("shift", () => {
  assertEquals(card.y1, 225);
  assertEquals(card.y2, 278);
  assert(card.hash > 0);
});`,
    `Deno.test("shift", () => {
  assertEquals(card.y1, 225);
});`,
  ));
  assertEquals(findings.length, 2);
  assertEquals(findings[0].kind, "assertion-drop");
  assertEquals(findings[0].subject, "assertEquals");
  assertEquals(findings[0].before, "2");
  assertEquals(findings[0].after, "1");
  assertEquals(findings[1].subject, "assert");
  assertEquals(findings[1].after, "0");
});

Deno.test("test-weakening guard flags removed test cases", () => {
  const findings = analyzeTestFile(diff(
    `Deno.test("a", () => { assertEquals(1, 1); });
Deno.test("b", () => { assertEquals(2, 2); });`,
    `Deno.test("a", () => { assertEquals(1, 1); });`,
  ));
  const removed = findings.filter((finding) => finding.kind === "test-removed");
  assertEquals(removed.length, 1);
  assertEquals(removed[0].before, "2");
  assertEquals(removed[0].after, "1");
});

Deno.test("test-weakening guard flags a loosened tolerance", () => {
  const findings = analyzeTestFile(diff(
    `Deno.test("same slot", () => {
  const tolerance = 5;
  assertEquals(dy <= tolerance, true);
});`,
    `Deno.test("same slot", () => {
  const tolerance = 17;
  assertEquals(dy <= tolerance, true);
});`,
  ));
  assertEquals(findings.length, 1);
  assertEquals(findings[0].kind, "threshold-loosened");
  assertEquals(findings[0].subject, "tolerance");
  assertEquals(findings[0].before, "5");
  assertEquals(findings[0].after, "17");
});

Deno.test("test-weakening guard flags a shrunk 17px shift stimulus", () => {
  const findings = analyzeTestFile(diff(
    `Deno.test("one pitch shift", () => {
  const row = { yc: 100 };
  assertEquals(shiftUp(row, 17), true);
});`,
    `Deno.test("one pitch shift", () => {
  const row = { yc: 100 };
  assertEquals(shiftUp(row, 5), true);
});`,
  ));
  assertEquals(findings.length, 1);
  assertEquals(findings[0].kind, "stimulus-weakened");
  assertEquals(findings[0].before, "17");
  assertEquals(findings[0].after, "5");
  assertEquals(findings[0].message.includes("17 → 5"), true);
});

Deno.test("test-weakening guard does not flag tighter or stronger tests", () => {
  const findings = analyzeTestFile(diff(
    `Deno.test("limits", () => {
  const tolerance = 17;
  assertEquals(shiftUp(row, 5), true);
  assertEquals(a, 1);
});`,
    `Deno.test("limits", () => {
  const tolerance = 5;
  assertEquals(shiftUp(row, 17), true);
  assertEquals(a, 1);
  assertEquals(b, 2);
  assertThrows(() => run(), Error);
});`,
  ));
  assertEquals(findings, []);
});

Deno.test("test-weakening guard ignores newly added test files", () => {
  const report = analyzeTestWeakening([{
    path: "verify/new.test.ts",
    before: "",
    after: 'Deno.test("x", () => {});',
  }]);
  assertEquals(report.findings, []);
  assertEquals(report.checkedFiles, 1);
});

Deno.test("test-weakening guard reports each finding with file context", () => {
  const report = analyzeTestWeakening([
    diff(
      `Deno.test("x", () => { assertEquals(a, 1); assertEquals(b, 2); });`,
      `Deno.test("x", () => { assertEquals(a, 1); });`,
    ),
    {
      path: "src/uploader.test.ts",
      before: `Deno.test("y", () => { assertEquals(1, 1); });`,
      after: ``,
    },
  ]);
  assertEquals(report.checkedFiles, 2);
  assertEquals(report.findings.length, 3);
  assertEquals(report.findings[0].path, "src/uploader.test.ts");
  assertEquals(report.findings[0].kind, "assertion-drop");
  assertEquals(summarizeTestWeakening(report).includes("3 finding(s)"), true);
});

Deno.test("test-weakening guard does not flag splitting a test file", () => {
  const shared = `Deno.test("shift", () => {
  assertEquals(card.y1, 225);
  assertEquals(card.y2, 278);
  assert(card.hash > 0);
});`;
  const moved = `Deno.test("vanish", () => {
  assertEquals(card.y1, 0);
  assert(card.gone);
});`;
  const report = analyzeTestWeakening([
    {
      path: "video-analyzer/live_next/feed_cards.test.ts",
      before: `${shared}\n${moved}\n`,
      after: `${shared}\n`,
    },
    {
      path: "video-analyzer/live_next/feed_vanish.test.ts",
      before: "",
      after: `${moved}\n`,
    },
  ]);
  assertEquals(report.findings, []);
  assertEquals(report.checkedFiles, 2);
});

Deno.test("test-weakening guard flags a net assertion drop across files", () => {
  const report = analyzeTestWeakening([
    {
      path: "video-analyzer/live_next/feed_cards.test.ts",
      before: `Deno.test("shift", () => {
  assertEquals(card.y1, 225);
  assertEquals(card.y2, 278);
  assert(card.hash > 0);
});`,
      after: `Deno.test("shift", () => {
  assertEquals(card.y1, 225);
});`,
    },
    {
      path: "video-analyzer/live_next/feed_vanish.test.ts",
      before: "",
      after: `Deno.test("vanish", () => {
  assert(card.gone);
});`,
    },
  ]);
  const kinds = report.findings.map((finding) => finding.kind);
  assertEquals(kinds.includes("assertion-drop"), true);
  assertEquals(kinds.includes("test-removed"), false);
});

Deno.test("test-weakening guard flags newly ignored or skipped tests", () => {
  const report = analyzeTestWeakening([{
    path: "video-analyzer/live_next/feed_cards.test.ts",
    before: `Deno.test("shift", () => {
  assertEquals(card.y1, 225);
});`,
    after: `Deno.test("shift", { ignore: true }, () => {
  assertEquals(card.y1, 225);
});`,
  }]);
  const skipped = report.findings.filter((f) => f.kind === "test-skipped");
  assertEquals(skipped.length, 1);
  assertEquals(skipped[0].before, "0");
  assertEquals(skipped[0].after, "1");
});

Deno.test("test-weakening guard does not flag moving an ignored test", () => {
  const ignored = `Deno.test("shift", { ignore: true }, () => {
  assertEquals(card.y1, 225);
});\n`;
  const report = analyzeTestWeakening([
    {
      path: "video-analyzer/live_next/feed_cards.test.ts",
      before: ignored,
      after: "",
    },
    {
      path: "video-analyzer/live_next/feed_shift.test.ts",
      before: "",
      after: ignored,
    },
  ]);
  assertEquals(report.findings, []);
});

Deno.test("test-weakening diff collector accepts a split test file", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-test-split-" });
  try {
    await git(root, ["init", "-b", "main"]);
    await Deno.writeTextFile(
      join(root, "feed_cards.test.ts"),
      `Deno.test("shift", () => { assertEquals(a, 1); });\n` +
        `Deno.test("vanish", () => { assertEquals(b, 2); });\n`,
    );
    await git(root, ["add", "-A"]);
    await commitAll(root, "baseline");
    await git(root, ["checkout", "-b", "feature"]);

    await Deno.writeTextFile(
      join(root, "feed_cards.test.ts"),
      `Deno.test("shift", () => { assertEquals(a, 1); });\n`,
    );
    await Deno.writeTextFile(
      join(root, "feed_vanish.test.ts"),
      `Deno.test("vanish", () => { assertEquals(b, 2); });\n`,
    );
    await git(root, ["add", "-A"]);
    await commitAll(root, "split");

    const report = await collectTestWeakening(root, "main");
    assertEquals(report.skipped, undefined);
    assertEquals(report.checkedFiles, 2);
    assertEquals(report.findings, []);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

async function git(root: string, args: string[]): Promise<void> {
  const res = await runCmd("git", args, root);
  if (!res.ok) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
}

async function commitAll(root: string, message: string): Promise<void> {
  await git(root, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-am",
    message,
  ]);
}

Deno.test("test-weakening diff collector sees a weakened commit on main", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-test-weakening-" });
  try {
    await git(root, ["init", "-b", "main"]);
    const file = join(root, "feed_cards.test.ts");
    await Deno.writeTextFile(
      file,
      `Deno.test("shift", () => {
  assertEquals(shiftUp(row, 17), true);
  assertEquals(card.y1, 225);
});\n`,
    );
    await git(root, ["add", "-A"]);
    await commitAll(root, "baseline");
    await git(root, ["checkout", "-b", "feature"]);

    await Deno.writeTextFile(
      file,
      `Deno.test("shift", () => {
  assertEquals(shiftUp(row, 5), true);
});\n`,
    );
    await git(root, ["add", "-A"]);
    await commitAll(root, "weaken");

    const report = await collectTestWeakening(root, "main");
    assertEquals(report.skipped, undefined);
    assertEquals(report.checkedFiles, 1);
    const kinds = report.findings.map((finding) => finding.kind);
    assertEquals(kinds.includes("assertion-drop"), true);
    assertEquals(kinds.includes("stimulus-weakened"), true);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("test-weakening diff collector ignores an added assertion", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-test-strength-" });
  try {
    await git(root, ["init", "-b", "main"]);
    const file = join(root, "feed_cards.test.ts");
    await Deno.writeTextFile(
      file,
      `Deno.test("shift", () => { assertEquals(a, 1); });\n`,
    );
    await git(root, ["add", "-A"]);
    await commitAll(root, "baseline");
    await git(root, ["checkout", "-b", "feature"]);

    await Deno.writeTextFile(
      file,
      `Deno.test("shift", () => { assertEquals(a, 1); assertEquals(b, 2); });\n`,
    );
    await git(root, ["add", "-A"]);
    await commitAll(root, "strengthen");

    const report = await collectTestWeakening(root, "main");
    assertEquals(report.findings, []);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});
