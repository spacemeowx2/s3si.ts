import { assert, assertEquals, fail } from "../../dev_deps.ts";
import { join } from "node:path";
import {
  assertEvalReportAdmissible,
  auditEvalReport,
  type EvalReportAudit,
  EvalReportContractError,
} from "./eval_report.ts";
import { runEvalReportCli } from "./eval_report_gate.ts";

const FIXTURES = new URL("./fixtures/train_audit/", import.meta.url);

async function loadFixture(name: string): Promise<Record<string, unknown>> {
  return JSON.parse(
    await Deno.readTextFile(new URL(name, FIXTURES)),
  ) as Record<string, unknown>;
}

function issueCodes(audit: EvalReportAudit): string[] {
  return audit.issues.map((issue) => issue.code);
}

Deno.test("complete report is admissible and keeps all required evidence", async () => {
  const audit = await auditEvalReport(
    await loadFixture("report_complete.json"),
  );
  assertEquals(audit.admissible, true);
  assertEquals(audit.verdict, "pass");
  assertEquals(audit.precision, 0.94);
  assertEquals(audit.recall, 0.91);
  assertEquals(audit.jitter.metric !== null, true);
  assertEquals(audit.jitter.samples, 5);
  assertEquals(audit.hit_frames, 2);
  assertEquals(audit.missed_gate_frames, 1);
});

Deno.test("a pass claim missing recall, jitter and miss gallery fails", async () => {
  const audit = await auditEvalReport(
    await loadFixture("report_incomplete.json"),
  );
  assertEquals(audit.admissible, false);
  assertEquals(audit.verdict, "fail");
  const codes = issueCodes(audit);
  assert(codes.includes("metrics.recall.missing"));
  assert(codes.includes("metrics.jitter.missing"));
  assert(codes.includes("frame_samples.missed_enemy_death_window.missing"));
  assert(codes.includes("claim.not_admitted"));
});

Deno.test("missing precision/recall and empty galleries are blocking", async () => {
  const audit = await auditEvalReport({
    verdict: "pass",
    metrics: { precision: 1.2 },
    confidence_jitter: { mean_abs_delta: 0.02 },
    frame_samples: { hits: [], missed_enemy_death_window: [] },
  });
  assertEquals(audit.admissible, false);
  const codes = issueCodes(audit);
  assert(codes.includes("metrics.precision.invalid"));
  assert(codes.includes("metrics.recall.missing"));
  assert(codes.includes("frame_samples.hits.empty"));
  assert(codes.includes("frame_samples.missed_enemy_death_window.empty"));
});

Deno.test("jitter accepts raw adjacent-frame samples but not one sample", async () => {
  const base = {
    metrics: { precision: 0.9, recall: 0.8 },
    frame_samples: {
      hits: ["a.png"],
      missed_enemy_death_window: ["b.png"],
    },
  };
  const sampled = await auditEvalReport({
    ...base,
    confidence_jitter: { samples: [0.9, 0.7, 0.85] },
  });
  assertEquals(sampled.admissible, true);
  assertEquals(sampled.jitter.metric, "adjacent_abs_delta");
  assertEquals(sampled.jitter.samples, 3);

  const single = await auditEvalReport({
    ...base,
    confidence_jitter: { samples: [0.9] },
  });
  assertEquals(single.admissible, false);
  assert(issueCodes(single).includes("metrics.jitter.invalid"));
});

Deno.test("gallery paths must be images", async () => {
  const audit = await auditEvalReport({
    metrics: { precision: 0.9, recall: 0.8 },
    confidence_jitter: { mean_abs_delta: 0.02 },
    frame_samples: {
      hits: ["notes.txt"],
      missed_enemy_death_window: ["b.png"],
    },
  });
  assertEquals(audit.admissible, false);
  assert(issueCodes(audit).includes("frame_samples.hits.invalid"));
});

Deno.test("checkFiles rejects a gallery whose images were not produced", async () => {
  const dir = await Deno.makeTempDir({ prefix: "eval-report-" });
  try {
    await Deno.mkdir(join(dir, "samples"), { recursive: true });
    await Deno.writeTextFile(join(dir, "samples", "hit.png"), "png");
    await Deno.writeTextFile(join(dir, "samples", "miss.png"), "png");
    const report = {
      verdict: "pass",
      metrics: { precision: 0.9, recall: 0.8 },
      confidence_jitter: { p95_abs_delta: 0.1 },
      frame_samples: {
        hits: ["samples/hit.png"],
        missed_enemy_death_window: ["samples/miss.png"],
      },
    };
    const present = await auditEvalReport(report, {
      reportDir: dir,
      checkFiles: true,
    });
    assertEquals(present.admissible, true);
    assertEquals(present.checked_files, 2);

    await Deno.remove(join(dir, "samples", "miss.png"));
    const missing = await auditEvalReport(report, {
      reportDir: dir,
      checkFiles: true,
    });
    assertEquals(missing.admissible, false);
    assert(issueCodes(missing).includes("frame_samples.missing_file"));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("assertEvalReportAdmissible throws with the missing evidence list", async () => {
  try {
    await assertEvalReportAdmissible({
      verdict: "pass",
      metrics: { precision: 0.9, recall: 0.8 },
      frame_samples: { hits: ["a.png"] },
    });
    fail("expected an inadmissible report to throw");
  } catch (error) {
    assert(error instanceof EvalReportContractError);
    assert(
      error.audit.issues.some((issue) =>
        issue.code === "metrics.jitter.missing"
      ),
    );
  }
});

Deno.test("CLI exits 1 for an incomplete report and 0 only with evidence", async () => {
  const dir = await Deno.makeTempDir({ prefix: "eval-report-cli-" });
  try {
    const incomplete = join(dir, "incomplete.json");
    await Deno.writeTextFile(
      incomplete,
      JSON.stringify(await loadFixture("report_incomplete.json")),
    );
    assertEquals(await runEvalReportCli(["--report", incomplete]), 1);

    const complete = join(dir, "complete.json");
    await Deno.writeTextFile(
      complete,
      JSON.stringify({
        verdict: "pass",
        metrics: { precision: 0.9, recall: 0.8 },
        confidence_jitter: { mean_abs_delta: 0.03 },
        frame_samples: {
          hits: ["hit.png"],
          missed_enemy_death_window: ["miss.png"],
        },
      }),
    );
    assertEquals(
      await runEvalReportCli(["--report", complete, "--no-check-files"]),
      0,
    );
    // With file checking on, the absent PNGs make the report inadmissible.
    assertEquals(await runEvalReportCli(["--report", complete]), 1);
    assertEquals(
      await runEvalReportCli(["--report", join(dir, "nope.json")]),
      2,
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});
