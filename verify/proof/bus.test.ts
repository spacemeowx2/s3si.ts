import { assert, assertEquals } from "../../dev_deps.ts";
import {
  BusUsageError,
  filesFromEvidenceBundle,
  looksLikeEvidenceComment,
  parseBusArgs,
  parseMetric,
  parsePublishArgs,
  parseVerifyArgs,
  planPublish,
} from "./bus.ts";
import { renderEvidenceComment } from "./evidence.ts";
import { EvidenceValidationError } from "./evidence.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MODEL = "c".repeat(64);

function blockBody(machine = "SpaceI5-950", verdict = "pass" as const): string {
  return renderEvidenceComment({
    kind: "ab-eval",
    head_sha: HEAD,
    machine,
    verdict,
    model_sha256: MODEL,
    metrics: { macro_f1: 0.93 },
  });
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

Deno.test("bus: publish args round-trip every flag", () => {
  const args = parsePublishArgs([
    "--pr",
    "167",
    "--kind",
    "ab-eval",
    "--machine",
    "SpaceI5-950",
    "--verdict",
    "pass",
    "--head-sha",
    HEAD,
    "--model-sha256",
    MODEL,
    "--metric",
    "macro_f1=0.931",
    "--metric",
    "discs=13",
    "--metric",
    "note=single-class",
    "--workflow",
    "live-next-golden-ab",
    "--generated-at",
    "2026-12-14T00:00:00.000Z",
    "--repo",
    "inkfarer/s3si.ts",
    "--dry-run",
    "--json",
  ]);
  assertEquals(args.command, "publish");
  assertEquals(args.pr, 167);
  assertEquals(args.kind, "ab-eval");
  assertEquals(args.machine, "SpaceI5-950");
  assertEquals(args.verdict, "pass");
  assertEquals(args.headSha, HEAD);
  assertEquals(args.modelSha256, MODEL);
  assertEquals(args.metrics, {
    macro_f1: 0.931,
    discs: 13,
    note: "single-class",
  });
  assertEquals(args.workflow, "live-next-golden-ab");
  assertEquals(args.repo, "inkfarer/s3si.ts");
  assertEquals(args.dryRun, true);
  assertEquals(args.json, true);
});

Deno.test("bus: publish rejects bad kinds, verdicts and missing flags", () => {
  throws(
    () => parsePublishArgs(["--pr", "1", "--kind", "vibes", "--machine", "x"]),
    "kind must be one of",
  );
  throws(
    () =>
      parsePublishArgs([
        "--pr",
        "1",
        "--kind",
        "ab-eval",
        "--machine",
        "x",
        "--verdict",
        "green",
      ]),
    'verdict must be "pass" or "fail"',
  );
  throws(
    () => parsePublishArgs(["--kind", "ab-eval", "--machine", "x"]),
    "requires --pr",
  );
  throws(() => parsePublishArgs(["--pr", "1"]), "requires --kind");
  throws(
    () => parsePublishArgs(["--pr", "1", "--kind", "ab-eval"]),
    "requires --machine",
  );
  throws(
    () =>
      parsePublishArgs(["--pr", "1", "--kind", "ab-eval", "--machine", "x"]),
    "requires --verdict",
  );
});

Deno.test("bus: verify args accept files-from, files and approval", () => {
  const fromBundle = parseVerifyArgs([
    "--pr",
    "167",
    "--files-from",
    "artifacts/pr-evidence.json",
    "--human-approval",
    "--out",
    "artifacts/proof-gate.json",
  ]);
  assertEquals(fromBundle.command, "verify");
  assertEquals(fromBundle.filesFrom, "artifacts/pr-evidence.json");
  assertEquals(fromBundle.humanApproval, true);
  assertEquals(fromBundle.out, "artifacts/proof-gate.json");

  const explicit = parseVerifyArgs(["--pr", "9", "--files", "a.ts, b.css ,"]);
  assertEquals(explicit.files, ["a.ts", "b.css"]);
  assertEquals(explicit.humanApproval, false);
  throws(
    () => parseVerifyArgs(["--pr", "9", "--bogus"]),
    "unknown verify option",
  );
});

Deno.test("bus: the subcommand selector is explicit", () => {
  const args = parseBusArgs([
    "publish",
    "--pr",
    "1",
    "--kind",
    "ab-eval",
    "--machine",
    "m",
    "--verdict",
    "pass",
  ]);
  assertEquals(args.command, "publish");
  throws(() => parseBusArgs([]), "expected a subcommand");
  throws(() => parseBusArgs(["frobnicate"]), "expected a subcommand");
});

Deno.test("bus: metrics coerce numbers and keep strings", () => {
  assertEquals(parseMetric("discs=13"), ["discs", 13]);
  assertEquals(parseMetric("macro_f1=0.931"), ["macro_f1", 0.931]);
  assertEquals(parseMetric("note=single-class"), ["note", "single-class"]);
  assertEquals(parseMetric("tag=13abc"), ["tag", "13abc"]);
  throws(() => parseMetric("no-equals"), "key=value");
  throws(() => parseMetric("=13"), "key=value");
  throws(() => parseMetric("bad key=1"), "invalid metric key");
  throws(() => parseMetric("empty="), "has no value");
});

Deno.test("bus: publish creates one comment, then updates it in place", () => {
  const first = planPublish({
    block: {
      kind: "ab-eval",
      head_sha: HEAD,
      machine: "SpaceI5-950",
      verdict: "pass",
      model_sha256: MODEL,
      metrics: { discs: 13 },
    },
    comments: [],
  });
  assertEquals(first.action, "create");
  assertEquals(first.commentId, undefined);

  const comments = [{ id: 42, body: blockBody() }];
  const update = planPublish({
    block: {
      kind: "ab-eval",
      head_sha: HEAD,
      machine: "SpaceI5-950",
      verdict: "fail",
      model_sha256: MODEL,
      metrics: { discs: 13 },
    },
    comments,
  });
  assertEquals(update.action, "update");
  assertEquals(update.commentId, 42);
  assertEquals(update.block.verdict, "fail");

  // A different machine never overwrites the first comment.
  const other = planPublish({
    block: {
      kind: "ab-eval",
      head_sha: HEAD,
      machine: "SpaceTB",
      verdict: "pass",
      model_sha256: MODEL,
      metrics: {},
    },
    comments,
  });
  assertEquals(other.action, "create");
});

Deno.test("bus: publishing an invalid block fails before any GitHub call", () => {
  throws(
    () =>
      planPublish({
        block: {
          kind: "ab-eval",
          head_sha: HEAD,
          machine: "SpaceTB",
          verdict: "pass",
          metrics: {},
        },
        comments: [],
      }),
    "model_sha256",
  );
  try {
    planPublish({
      block: { kind: "nope" } as unknown as Record<string, unknown>,
      comments: [],
    });
    throw new Error("expected a validation error");
  } catch (error) {
    assert(error instanceof EvidenceValidationError);
  }
});

Deno.test("bus: evidence bundles yield changed file paths", () => {
  const bundle = {
    changes: { files: [{ path: "src/a.ts" }, { path: "gui/src/App.tsx" }] },
  };
  assertEquals(filesFromEvidenceBundle(bundle), [
    "src/a.ts",
    "gui/src/App.tsx",
  ]);
  assertEquals(
    filesFromEvidenceBundle({ changedFiles: ["a.ts", "b.ts"] }),
    ["a.ts", "b.ts"],
  );
  assertEquals(filesFromEvidenceBundle(["a.ts", "b.ts"]), ["a.ts", "b.ts"]);
  assertEquals(filesFromEvidenceBundle({}), []);
  assertEquals(filesFromEvidenceBundle(null), []);
});

Deno.test("bus: marker detection is narrow", () => {
  assert(looksLikeEvidenceComment(blockBody()));
  assert(!looksLikeEvidenceComment("<!-- s3si-pr-evidence -->"));
  assert(!looksLikeEvidenceComment(""));
});

Deno.test("bus: usage errors are typed", () => {
  try {
    parseBusArgs(["verify"]);
    throw new Error("expected a usage error");
  } catch (error) {
    assert(error instanceof BusUsageError);
  }
});
