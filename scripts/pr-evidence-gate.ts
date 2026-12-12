import type { PrEvidence } from "../verify/pr-evidence.ts";
import { renderEvidenceComment } from "../verify/pr-comment.ts";

interface Args {
  evidence: string;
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
  deno run -A scripts/pr-evidence-gate.ts --evidence <json> [--gate] [--comment-out <md>]

The comment template lives in verify/pr-comment.ts so the 30-day expiry copy,
the interactive review link and the before/after tables stay unit-tested.
`);
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  const evidence = JSON.parse(
    await Deno.readTextFile(args.evidence),
  ) as PrEvidence;

  if (args.json) console.log(JSON.stringify(evidence.risk, null, 2));

  if (args.commentOut) {
    await Deno.writeTextFile(args.commentOut, renderEvidenceComment(evidence));
  }

  if (args.gate) {
    const eligible = evidence.risk.tier === 1 &&
      evidence.risk.autoMergeEligible;
    console.log(
      `gate: tier=${evidence.risk.tier} autoMergeEligible=${evidence.risk.autoMergeEligible}`,
    );
    const weakening = evidence.testWeakening?.findings.length ?? 0;
    if (weakening > 0) {
      console.log(
        `gate: 🔴 test-weakening guard tripped (${weakening} finding(s)) — manual review required`,
      );
    }
    for (const reason of evidence.risk.reasons) {
      console.log(`reason: ${reason}`);
    }
    if (!eligible) Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
