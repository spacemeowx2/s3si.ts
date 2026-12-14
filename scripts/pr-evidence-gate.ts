import type { PrEvidence } from "../verify/pr-evidence.ts";
import type { ProofGate } from "../verify/proof/gate.ts";
import { renderEvidenceComment } from "../verify/pr-comment.ts";

interface Args {
  evidence: string;
  proof?: string;
  commentOut?: string;
  gate: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    evidence: "artifacts/pr-evidence.json",
    gate: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--evidence":
        args.evidence = argv[++i];
        break;
      case "--proof":
        args.proof = argv[++i];
        break;
      case "--comment-out":
        args.commentOut = argv[++i];
        break;
      case "--gate":
        args.gate = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        console.log(`PR Evidence Gate

Usage:
  deno run -A scripts/pr-evidence-gate.ts --evidence <json> [--proof <json>]
      [--gate] [--comment-out <md>]

--proof points at the \`evidence:verify\` output (artifacts/proof-gate.json).
With --gate, an external boundary that is not unlocked on the current head
keeps auto-merge off, even if every check is green.

The comment template lives in verify/pr-comment.ts so the 30-day expiry copy,
the interactive review link, the before/after tables and the proof block stay
unit-tested.
`);
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  return args;
}

/** Prefix-tolerant sha comparison, mirroring `headMatches` in the bus. */
function sameHead(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

/**
 * Re-read the raw proof gate and refuse anything that is not a pass on this
 * exact head. This is the last line of defence before `gh pr merge --auto`:
 * the evidence bundle already carries the verdict, but a stale artifact from an
 * older head must never be able to unlock the current one.
 */
export function checkProofGate(
  evidence: PrEvidence,
  proof: ProofGate | null | undefined,
): { ok: boolean; reason: string } {
  const riskProof = evidence.risk.proof;
  if (!proof) {
    return riskProof.boundary === "proven-internal"
      ? { ok: true, reason: "proven-internal: no external evidence required" }
      : {
        ok: false,
        reason: `requires-external-evidence (${
          riskProof.required.join(", ")
        }) but no proof gate artifact was provided`,
      };
  }
  if (
    evidence.context.headSha &&
    !sameHead(proof.headSha ?? "", evidence.context.headSha)
  ) {
    return {
      ok: false,
      reason: `proof gate was evaluated for ${
        String(proof.headSha ?? "").slice(0, 12)
      } but the PR head is ${evidence.context.headSha.slice(0, 12)}`,
    };
  }
  if (riskProof.boundary === "proven-internal") {
    return {
      ok: true,
      reason: "proven-internal: no external evidence required",
    };
  }
  if (proof.unlocked === true && proof.state === "satisfied") {
    return {
      ok: true,
      reason: `evidence mounted: ${(proof.satisfied ?? []).join(", ")}`,
    };
  }
  if (proof.state === "approved-manual") {
    return {
      ok: false,
      reason:
        "human approval recorded, but external evidence is absent: merge this PR manually (automation stays off)",
    };
  }
  return {
    ok: false,
    reason: `proof gate state=${proof.state ?? "unknown"}: ${
      (proof.reasons ?? []).join("; ") || "evidence missing"
    }`,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  const evidence = JSON.parse(
    await Deno.readTextFile(args.evidence),
  ) as PrEvidence;

  let proof: ProofGate | null = null;
  if (args.proof) {
    try {
      proof = JSON.parse(await Deno.readTextFile(args.proof)) as ProofGate;
    } catch {
      proof = null;
    }
  }

  if (args.json) console.log(JSON.stringify(evidence.risk, null, 2));

  if (args.commentOut) {
    await Deno.writeTextFile(args.commentOut, renderEvidenceComment(evidence));
  }

  if (args.gate) {
    const eligible = evidence.risk.tier === 1 &&
      evidence.risk.autoMergeEligible;
    console.log(
      `gate: tier=${evidence.risk.tier} autoMergeEligible=${evidence.risk.autoMergeEligible} boundary=${evidence.risk.proof.boundary}`,
    );
    const weakening = evidence.testWeakening?.findings.length ?? 0;
    if (weakening > 0) {
      console.log(
        `gate: 🔴 test-weakening guard tripped (${weakening} finding(s)) — manual review required`,
      );
    }
    const proofCheck = checkProofGate(evidence, proof);
    console.log(
      `proof: ${proofCheck.ok ? "✅" : "🔒"} ${proofCheck.reason}`,
    );
    for (const reason of evidence.risk.reasons) {
      console.log(`reason: ${reason}`);
    }
    if (!eligible || !proofCheck.ok) Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
