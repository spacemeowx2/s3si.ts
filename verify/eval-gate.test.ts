import { assert, assertEquals } from "../dev_deps.ts";
import { join } from "node:path";
import { checkEvalGateContract } from "./guardrails.ts";
import { REPO_ROOT } from "./worktree.ts";

Deno.test("repo satisfies the visual-model evaluation gate contract", async () => {
  const findings = await checkEvalGateContract(REPO_ROOT);
  const gateFindings = findings.filter((finding) =>
    finding.ruleId.startsWith("EVAL-")
  );
  assertEquals(
    gateFindings.map((finding) => `${finding.ruleId}: ${finding.message}`),
    [],
  );
});

Deno.test("removing the leakage gate is a static error", async () => {
  const dir = await Deno.makeTempDir({ prefix: "eval-gate-" });
  try {
    await Deno.mkdir(join(dir, "video-analyzer", "eval"), {
      recursive: true,
    });
    const findings = await checkEvalGateContract(dir);
    assert(findings.length > 0);
    assert(findings.every((finding) => finding.ruleId === "EVAL-GATE-MISSING"));
    assert(
      findings.some((finding) =>
        finding.file === "video-analyzer/eval/train_audit_gate.ts"
      ),
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});
