import { strictGolden } from "./test-fixtures.ts";
import { assert, assertEquals } from "../../dev_deps.ts";
import {
  evaluateEvidence,
  EVIDENCE_MARKER_PREFIX,
  EVIDENCE_MARKER_SUFFIX,
  evidenceIdentity,
  evidenceMarker,
  headMatches,
  parseEvidenceBlocks,
  parseEvidenceComments,
  renderEvidenceComment,
  selectEvidenceCommentToUpdate,
  serializeEvidenceBlock,
  summarizeEvidence,
  validateEvidenceBlock,
} from "./evidence.ts";
import type { EvidenceBlock } from "./types.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OLD_HEAD = "ffffffffffffffffffffffffffffffffffffffff";
const MODEL = "a".repeat(64);

function block(overrides: Partial<EvidenceBlock> = {}): EvidenceBlock {
  return {
    kind: "ab-eval",
    head_sha: HEAD,
    machine: "SpaceI5-950",
    verdict: "pass",
    model_sha256: MODEL,
    metrics: { macro_f1: 0.931, discs: 13 },
    ...overrides,
  };
}

function throws(fn: () => unknown, expected: string): void {
  try {
    fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert(
      message.includes(expected),
      `expected "${expected}" in "${message}"`,
    );
    return;
  }
  throw new Error(`expected a throw containing "${expected}"`);
}

Deno.test("evidence: marker uses the documented v1 wire format", () => {
  const marker = evidenceMarker(block());
  assert(marker.startsWith(EVIDENCE_MARKER_PREFIX));
  assert(marker.endsWith(EVIDENCE_MARKER_SUFFIX));
  const json = marker
    .slice(EVIDENCE_MARKER_PREFIX.length, -EVIDENCE_MARKER_SUFFIX.length);
  const decoded = JSON.parse(json) as Record<string, unknown>;
  assertEquals(decoded.kind, "ab-eval");
  assertEquals(decoded.head_sha, HEAD);
  assertEquals(decoded.machine, "SpaceI5-950");
  assertEquals(decoded.verdict, "pass");
  assertEquals(decoded.model_sha256, MODEL);
  assertEquals(decoded.metrics, { discs: 13, macro_f1: 0.931 });
});

Deno.test("evidence: serialization is stable regardless of metrics order", () => {
  const a = evidenceMarker(block({ metrics: { discs: 13, macro_f1: 0.931 } }));
  const b = evidenceMarker(block({ metrics: { macro_f1: 0.931, discs: 13 } }));
  assertEquals(a, b);
  assertEquals(
    serializeEvidenceBlock(block()),
    serializeEvidenceBlock(block()),
  );
});

Deno.test("evidence: render → parse round-trips every field", () => {
  const variants: Array<Partial<EvidenceBlock>> = [
    {},
    { verdict: "fail" as const, metrics: {} },
    {
      kind: "ui-review" as const,
      model_sha256: undefined,
      metrics: { scenarios: 6, changed: 1 },
    },
    {
      kind: "release-audit" as const,
      machine: "SpaceTB",
      metrics: { packages: 4 },
    },
    { kind: "contract-audit" as const, model_sha256: undefined },
  ];
  for (const overrides of variants) {
    const original = block(overrides);
    const body = renderEvidenceComment(original, {
      generatedAt: "2026-12-14T00:00:00.000Z",
    });
    const parsed = parseEvidenceBlocks(body);
    assertEquals(parsed.issues, []);
    assertEquals(parsed.blocks.length, 1);
    assertEquals(parsed.blocks[0].block.kind, original.kind);
    assertEquals(parsed.blocks[0].block.head_sha, original.head_sha);
    assertEquals(parsed.blocks[0].block.machine, original.machine);
    assertEquals(parsed.blocks[0].block.verdict, original.verdict);
    assertEquals(parsed.blocks[0].block.model_sha256, original.model_sha256);
    assertEquals(parsed.blocks[0].block.metrics, original.metrics);
  }
});

Deno.test("evidence: the rendered comment carries a human summary table", () => {
  const body = renderEvidenceComment(block());
  assert(body.includes("### 🧾 External evidence — `ab-eval` · 🟢 pass"));
  assert(body.includes("| Machine | `SpaceI5-950` |"));
  assert(body.includes("| `macro_f1` | 0.931 |"));
  assert(body.includes("| `discs` | 13 |"));
  assert(body.includes(MODEL));
});

Deno.test("evidence: validation rejects missing, malformed and unknown fields", () => {
  throws(() => validateEvidenceBlock({}), "kind");
  throws(
    () => validateEvidenceBlock({ ...block(), kind: "vibes" }),
    "kind must be one of",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), head_sha: "abc" }),
    "head_sha",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), head_sha: undefined }),
    "head_sha",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), machine: "" }),
    "machine",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), machine: "space tb" }),
    "machine",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), verdict: "green" }),
    "verdict",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), model_sha256: "deadbeef" }),
    "model_sha256",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), metrics: { ok: true } }),
    "metrics.ok",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), approve: true }),
    "unknown evidence field",
  );
  throws(
    () => validateEvidenceBlock("nope"),
    "JSON object",
  );
});

Deno.test("evidence: ab-eval and release-audit must carry the artifact hash", () => {
  throws(
    () => validateEvidenceBlock({ ...block(), model_sha256: undefined }),
    "must carry model_sha256",
  );
  throws(
    () =>
      validateEvidenceBlock({
        ...block({ kind: "release-audit" }),
        model_sha256: undefined,
      }),
    "must carry model_sha256",
  );
  // UI and contract evidence may omit it.
  assert(
    validateEvidenceBlock({
      ...block({ kind: "ui-review" }),
      model_sha256: undefined,
    }).kind === "ui-review",
  );
});

Deno.test("evidence: malformed markers are issues, never evidence", () => {
  const badJson = parseEvidenceBlocks(
    `<!-- s3si-evidence:v1 {not json} -->`,
  );
  assertEquals(badJson.blocks.length, 0);
  assertEquals(badJson.issues.length, 1);

  const badFields = parseEvidenceBlocks(
    `<!-- s3si-evidence:v1 {"kind":"ab-eval","head_sha":"zzz"} -->`,
  );
  assertEquals(badFields.blocks.length, 0);
  assertEquals(badFields.issues.length, 1);
});

Deno.test("evidence: multiple blocks coexist in one comment", () => {
  const body = [
    renderEvidenceComment(block()),
    renderEvidenceComment(
      block({ kind: "ui-review", model_sha256: undefined }),
    ),
  ].join("\n");
  const parsed = parseEvidenceBlocks(body);
  assertEquals(parsed.blocks.length, 2);
  assertEquals(
    parsed.blocks.map((entry) => entry.block.kind).sort(),
    ["ab-eval", "ui-review"],
  );
});

Deno.test("evidence: publishing is idempotent per (kind, machine)", () => {
  const comments = [
    {
      id: 11,
      body: renderEvidenceComment(
        block({ kind: "ab-eval", machine: "SpaceTB", verdict: "fail" }),
      ),
    },
    {
      id: 12,
      body: renderEvidenceComment(
        block({
          kind: "ui-review",
          machine: "SpaceTB",
          model_sha256: undefined,
        }),
      ),
    },
    { id: 13, body: "unrelated comment" },
  ];

  const target = selectEvidenceCommentToUpdate(comments, {
    kind: "ab-eval",
    machine: "SpaceTB",
  });
  assertEquals(target?.id, 11);

  // Same machine, different kind: separate comment.
  const ui = selectEvidenceCommentToUpdate(comments, {
    kind: "ui-review",
    machine: "SpaceTB",
  });
  assertEquals(ui?.id, 12);

  // Unknown machine: create a new comment instead of overwriting someone else.
  assertEquals(
    selectEvidenceCommentToUpdate(comments, {
      kind: "ab-eval",
      machine: "SpaceI5-950",
    }),
    null,
  );

  // The newest matching comment wins when history contains duplicates.
  const duplicated = [
    ...comments,
    { id: 21, body: renderEvidenceComment(block({ machine: "SpaceTB" })) },
  ];
  assertEquals(
    selectEvidenceCommentToUpdate(duplicated, {
      kind: "ab-eval",
      machine: "SpaceTB",
    })?.id,
    21,
  );
  assertEquals(
    evidenceIdentity({ kind: "ab-eval", machine: "spacetb" }),
    evidenceIdentity({ kind: "ab-eval", machine: "SpaceTB" }),
  );
});

Deno.test("evidence: comments without markers are ignored", () => {
  const parsed = parseEvidenceComments([
    { id: 1, body: "plain comment" },
    { id: 2, body: "<!-- s3si-pr-evidence -->\nTier 1" },
  ]);
  assertEquals(parsed.blocks, []);
  assertEquals(parsed.issues, []);
});

Deno.test("evidence: a stale head_sha is never a pass", () => {
  const [status] = evaluateEvidence({
    headSha: HEAD,
    required: ["ab-eval"],
    blocks: [{ block: block({ head_sha: OLD_HEAD }) }],
  });
  assertEquals(status.state, "stale");
  assert(status.detail.includes("re-run"));
  assertEquals(status.heads, [OLD_HEAD]);
});

Deno.test("evidence: prefix shas match in both directions", () => {
  assert(headMatches(HEAD, HEAD));
  assert(headMatches(HEAD.slice(0, 12), HEAD));
  assert(headMatches(HEAD, HEAD.slice(0, 7)));
  assert(!headMatches(OLD_HEAD, HEAD));
  assert(!headMatches("", HEAD));
});

Deno.test("evidence: verdict fail blocks the gate even next to a pass", () => {
  const [status] = evaluateEvidence({
    headSha: HEAD,
    required: ["ab-eval"],
    blocks: [
      { block: block({ machine: "SpaceI5-950", verdict: "pass" }) },
      { block: block({ machine: "SpaceTB", verdict: "fail" }) },
    ],
  });
  assertEquals(status.state, "fail");
  assertEquals(status.machines, ["SpaceTB"]);
});

Deno.test("evidence: multiple machines and kinds coexist independently", () => {
  const statuses = evaluateEvidence({
    headSha: HEAD,
    required: ["ab-eval", "release-audit", "ui-review"],
    blocks: [
      { block: block({ machine: "S8845Box", metrics: strictGolden }) },
      { block: block({ machine: "SpaceTB", metrics: strictGolden }) },
      {
        block: block({
          kind: "ui-review",
          machine: "SpaceTB",
          model_sha256: undefined,
        }),
      },
      // release-audit only exists for an older head.
      { block: block({ kind: "release-audit", head_sha: OLD_HEAD }) },
    ],
  });
  assertEquals(statuses.map((status) => status.kind), [
    "ab-eval",
    "release-audit",
    "ui-review",
  ]);
  assertEquals(statuses[0].state, "pass");
  assertEquals(statuses[0].machines, ["S8845Box", "SpaceTB"]);
  assertEquals(statuses[1].state, "stale");
  assertEquals(statuses[2].state, "pass");
  assertEquals(
    summarizeEvidence(statuses),
    "🟢 ab-eval · 🟡 release-audit · 🟢 ui-review",
  );
});

Deno.test("evidence: missing evidence is reported once per required kind", () => {
  const statuses = evaluateEvidence({
    headSha: HEAD,
    required: ["ab-eval", "ui-review"],
    blocks: [],
  });
  assertEquals(statuses.map((status) => status.state), ["missing", "missing"]);
  assertEquals(statuses[0].detail, "no ab-eval evidence published for this PR");
});

Deno.test("evidence: values that would close the marker are rejected", () => {
  throws(
    () => validateEvidenceBlock({ ...block(), metrics: { note: "x --> y" } }),
    "must not contain",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), metrics: { note: "a\nb" } }),
    "must not contain",
  );
  throws(
    () => validateEvidenceBlock({ ...block(), workflow: "a\nb" }),
    "single-line",
  );
});
