import { assert, assertEquals } from "../../dev_deps.ts";
import { renderEvidenceComment } from "./evidence.ts";
import {
  describeProofGate,
  evaluateProofGate,
  type ProofGate,
} from "./gate.ts";
import type { EvidenceBlock } from "./types.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OLD_HEAD = "ffffffffffffffffffffffffffffffffffffffff";
const MODEL = "b".repeat(64);

function block(overrides: Partial<EvidenceBlock> = {}): EvidenceBlock {
  return {
    kind: "ab-eval",
    head_sha: HEAD,
    machine: "SpaceI5-950",
    verdict: "pass",
    model_sha256: MODEL,
    metrics: { macro_f1: 0.931 },
    ...overrides,
  };
}

function gate(
  files: string[],
  options: {
    blocks?: EvidenceBlock[];
    humanApproved?: boolean;
    headSha?: string;
  } = {},
): ProofGate {
  return evaluateProofGate({
    headSha: options.headSha ?? HEAD,
    files,
    comments: (options.blocks ?? []).map((entry) => ({
      id: 1,
      body: renderEvidenceComment(entry),
    })),
    humanApproved: options.humanApproved,
  });
}

Deno.test("gate: internal diff needs no proof and stays open", () => {
  const result = gate(["src/RankTracker.ts", "verify/risk.test.ts"]);
  assertEquals(result.state, "not-required");
  assertEquals(result.required, []);
  assertEquals(result.unlocked, true);
  assertEquals(result.unlockedBy, null);
  assertEquals(result.reasons, []);
  assertEquals(
    describeProofGate(result),
    "proven-internal — no external evidence required",
  );
});

Deno.test("gate: model pipeline without evidence is locked by default", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"]);
  assertEquals(result.boundary, "requires-external-evidence");
  assertEquals(result.required, ["ab-eval"]);
  assertEquals(result.state, "missing");
  assertEquals(result.unlocked, false);
  assertEquals(result.unlockedBy, null);
  assert(result.reasons.some((reason) => reason.includes("ab-eval")));
  assertEquals(
    describeProofGate(result),
    "blocked — missing ab-eval evidence",
  );
});

Deno.test("gate: a pass block on the current head unlocks automation", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block()],
  });
  assertEquals(result.state, "satisfied");
  assertEquals(result.unlocked, true);
  assertEquals(result.unlockedBy, "evidence");
  assertEquals(result.satisfied, ["ab-eval"]);
  assertEquals(result.missing, []);
  assert(describeProofGate(result).startsWith("proof mounted"));
});

Deno.test("gate: stale head evidence keeps the gate locked", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block({ head_sha: OLD_HEAD })],
  });
  assertEquals(result.state, "stale");
  assertEquals(result.unlocked, false);
  assert(result.reasons.some((reason) => reason.includes("ab-eval")));
});

Deno.test("gate: fail verdict locks the gate even with a human approval", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block({ verdict: "fail" })],
    humanApproved: true,
  });
  assertEquals(result.state, "failed");
  assertEquals(result.unlocked, false);
  assertEquals(result.unlockedBy, null);
  assertEquals(result.humanApproved, true);
  assert(result.reasons.some((reason) => reason.includes("failing")));
});

Deno.test("gate: approval without evidence allows a manual merge only", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    humanApproved: true,
  });
  assertEquals(result.state, "approved-manual");
  assertEquals(result.unlocked, false);
  assertEquals(result.unlockedBy, "human-approval");
  assert(result.reasons[0].includes("merged manually"));
  assert(describeProofGate(result).includes("merge manually"));
});

Deno.test("gate: every required kind must pass for multiple boundaries", () => {
  const files = [
    "video-analyzer/live_next/temporal.ts",
    "src/constant.ts",
    "gui/src/style.css",
    "src/splatnet3.ts",
  ];
  const partial = gate(files, {
    blocks: [block(), block({ kind: "ui-review", model_sha256: undefined })],
  });
  assertEquals(partial.required, [
    "ab-eval",
    "release-audit",
    "ui-review",
    "contract-audit",
  ]);
  assertEquals(partial.satisfied, ["ab-eval", "ui-review"]);
  assertEquals(partial.missing, ["release-audit", "contract-audit"]);
  assertEquals(partial.unlocked, false);

  const complete = gate(files, {
    blocks: [
      block(),
      block({ kind: "ui-review", model_sha256: undefined }),
      block({ kind: "release-audit" }),
      block({ kind: "contract-audit", model_sha256: undefined }),
    ],
  });
  assertEquals(complete.state, "satisfied");
  assertEquals(complete.missing, []);
  assertEquals(complete.unlocked, true);
});

Deno.test("gate: marker JSON round-trips through the comment path", () => {
  const result = gate(["video-analyzer/live_next/temporal.ts"], {
    blocks: [block({ machine: "SpaceTB", metrics: { discs: 13, fps: 58.7 } })],
  });
  assertEquals(result.evidence[0].machines, ["SpaceTB"]);
  assertEquals(result.boundaryReport.byKind["ab-eval"], [
    "video-analyzer/live_next/temporal.ts",
  ]);
  assertEquals(result.issues, []);
});

Deno.test("gate: malformed marker blocks are reported, not trusted", () => {
  const result = evaluateProofGate({
    headSha: HEAD,
    files: ["video-analyzer/live_next/temporal.ts"],
    comments: [
      {
        id: 5,
        body:
          '<!-- s3si-evidence:v1 {"kind":"ab-eval","head_sha":"0123456"} -->',
      },
    ],
  });
  assertEquals(result.unlocked, false);
  assertEquals(result.state, "missing");
  assertEquals(result.issues.length, 1);
});
