import { assert, assertEquals } from "../dev_deps.ts";
import { acceptanceHeader } from "./cli.ts";
import fixture from "./fixtures/support-followup.json" with { type: "json" };
import {
  buildArtifactPaths,
  renderHtmlViewer,
  renderMarkdownReport,
  summarizeSupportCases,
  supportNotice,
  writeArtifacts,
} from "./report.ts";
import type { Followup } from "./support-followup.ts";
import { checkSupportCases } from "./support-gate.ts";
import type { AcceptanceReport, CommandCheckResult } from "./types.ts";

function command(outputTail?: string): CommandCheckResult {
  return {
    id: "support-cases",
    name: "Support case evidence",
    command: "deno task verify:support",
    cwd: ".",
    status: "pass",
    durationMs: 1,
    exitCode: 0,
    summary: "Support case evidence passed",
    outputTail,
  };
}

function report(check: CommandCheckResult, dir = "."): AcceptanceReport {
  return {
    schemaVersion: 1,
    generatedAt: "2025-01-01T00:00:00Z",
    verdict: check.status === "pass" ? "PASS" : "FAIL",
    summary: "Automated checks",
    context: {
      source: "workspace",
      headSha: "a".repeat(40),
      targetDir: ".",
      worktreeCreated: false,
      changedFiles: [],
      affectedFeatures: [],
    },
    staticReport: {
      targetDir: ".",
      commands: [check],
      findings: [],
      durationMs: 1,
      status: check.status,
    },
    artifacts: buildArtifactPaths(dir, false),
  };
}

Deno.test("a passing acceptance still identifies unresolved support work across all outputs", async () => {
  const id = "win-live-entry-0116";
  const [line] = await checkSupportCases([
    { ...fixture as Followup, id, state: "changed" },
  ]);
  const tail = summarizeSupportCases(`${line} PRIVATE_DETAIL`);
  assertEquals(tail, `${id} changed`);
  const dir = await Deno.makeTempDir();
  try {
    const result = report(command(tail), dir);
    await writeArtifacts(result);
    const saved = JSON.parse(
      await Deno.readTextFile(result.artifacts.reportJson),
    );
    assertEquals(saved.verdict, "PASS");
    assertEquals(saved.staticReport.commands[0].outputTail, tail);
    for (
      const text of [
        acceptanceHeader(result),
        await Deno.readTextFile(result.artifacts.reportMd),
        await Deno.readTextFile(result.artifacts.viewerHtml),
      ]
    ) {
      assert(text.includes("PASS"));
      assert(text.includes("validates recorded claims only"));
      assert(text.includes("1 unresolved of 1"));
      assert(text.includes(`${id} (changed)`));
      assert(text.includes("installer verification incomplete"));
      assert(text.includes("player recovery unconfirmed"));
      assert(!text.includes("PRIVATE_DETAIL") && !text.includes(fixture.owner));
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("verified installers stay unresolved until the player confirms recovery", () => {
  const tail = summarizeSupportCases([
    "- case-one [maintainer] open (last failure on 1.1.1) — reopen",
    "- case-two [maintainer] verified (last failure on 1.1.1) — 1.1.2, awaiting player confirmation",
    "- case-three [maintainer] recovered — 1.1.2, confirmed",
  ].join("\r\n"));
  const note = supportNotice([command(tail)]);
  assert(note.includes("2 unresolved of 3"));
  assert(note.includes("case-one (open)"));
  assert(
    note.includes(
      "case-two (verified) — installer verified, awaiting player confirmation",
    ),
  );
  assert(note.includes("case-three (recovered) — player confirmed recovery"));
});

Deno.test("missing or unexpected support output never implies recovery or leaks diagnostics", () => {
  const unsafe = "<script>PRIVATE_DETAIL</script>";
  assertEquals(
    summarizeSupportCases(
      `- demo [maintainer] recovered — confirmed\n${unsafe}`,
    ),
    "",
  );
  assert(supportNotice([]).includes("was not checked"));
  assert(supportNotice([command()]).includes("unknown"));
  assert(supportNotice([command(unsafe)]).includes("unknown"));
  const failed = report({ ...command(unsafe), status: "fail", exitCode: 1 });
  for (
    const text of [
      acceptanceHeader(failed),
      renderMarkdownReport(failed),
      renderHtmlViewer(failed),
    ]
  ) {
    assert(text.includes("Support register check failed"));
    assert(!text.includes("PRIVATE_DETAIL"));
  }
});
