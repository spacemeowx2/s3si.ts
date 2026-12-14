import { assertEquals } from "../dev_deps.ts";
import { checkProofGateWiring } from "./guardrails.ts";

const WORKFLOW = `name: PR Evidence Gate
on:
  pull_request:
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - name: Verify cross-machine evidence (fail-closed)
        run: |
          deno task evidence:verify --pr "$PR_NUMBER" \\
            --head-sha "\${{ github.event.pull_request.head.sha }}" \\
            --human-approval \\
            --out artifacts/proof-gate.json
      - name: Label
        run: |
          if [ "$BOUNDARY" = "requires-external-evidence" ]; then true; fi
      - name: Enable auto-merge
        run: |
          if deno run -A scripts/pr-evidence-gate.ts \\
            --evidence artifacts/pr-evidence.json \\
            --proof artifacts/proof-gate.json --gate; then
            gh pr merge "$PR_NUMBER" --squash --auto
          else
            gh pr merge "$PR_NUMBER" --disable-auto || true
          fi
`;

async function withWorkflow(
  body: string | null,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    if (body !== null) {
      await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
      await Deno.writeTextFile(
        `${dir}/.github/workflows/pr-evidence.yaml`,
        body,
      );
    }
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("proof wiring: a fully wired workflow has no findings", async () => {
  await withWorkflow(WORKFLOW, async (dir) => {
    assertEquals(await checkProofGateWiring(dir), []);
  });
});

Deno.test("proof wiring: removing the evidence step is an error", async () => {
  await withWorkflow(
    WORKFLOW.replace("deno task evidence:verify", "true"),
    async (dir) => {
      const findings = await checkProofGateWiring(dir);
      assertEquals(findings.length, 1);
      assertEquals(findings[0].ruleId, "PROOF-GATE-WIRING");
      assertEquals(findings[0].severity, "error");
      assertEquals(
        findings[0].message,
        "pr-evidence.yaml does not run `deno task evidence:verify`.",
      );
    },
  );
});

Deno.test("proof wiring: dropping --proof or --head-sha is an error", async () => {
  await withWorkflow(
    WORKFLOW.replace("--proof artifacts/proof-gate.json ", ""),
    async (dir) => {
      const findings = await checkProofGateWiring(dir);
      assertEquals(findings.map((f) => f.ruleId), ["PROOF-GATE-WIRING"]);
      assertEquals(findings[0].message.includes("--proof"), true);
    },
  );
  await withWorkflow(
    WORKFLOW.replace(
      '--head-sha "${{ github.event.pull_request.head.sha }}"',
      "",
    ),
    async (dir) => {
      const findings = await checkProofGateWiring(dir);
      assertEquals(findings.map((f) => f.ruleId), ["PROOF-GATE-WIRING"]);
      assertEquals(findings[0].message.includes("--head-sha"), true);
    },
  );
});

Deno.test("proof wiring: dropping the approval flag or the label is an error", async () => {
  await withWorkflow(
    WORKFLOW.replace("--human-approval ", "").replace(
      "requires-external-evidence",
      "external",
    ),
    async (dir) => {
      const findings = await checkProofGateWiring(dir);
      assertEquals(findings.length, 2);
      for (const finding of findings) {
        assertEquals(finding.ruleId, "PROOF-GATE-WIRING");
      }
    },
  );
});

Deno.test("proof wiring: armed auto-merge must be disarmable", async () => {
  await withWorkflow(
    WORKFLOW.replace(
      '            gh pr merge "$PR_NUMBER" --disable-auto || true',
      "",
    ),
    async (dir) => {
      const findings = await checkProofGateWiring(dir);
      assertEquals(findings.length, 1);
      assertEquals(findings[0].fix.includes("--disable-auto"), true);
    },
  );
});

Deno.test("proof wiring: a missing workflow is not a finding", async () => {
  await withWorkflow(null, async (dir) => {
    assertEquals(await checkProofGateWiring(dir), []);
  });
});
