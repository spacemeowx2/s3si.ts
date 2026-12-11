import { assert, assertEquals, fail } from "../../dev_deps.ts";
import { join } from "node:path";
import {
  auditManifest,
  buildModelManifest,
  evaluateFiniteSmoke,
  parseDatasetManifest,
  runEmitManifestCli,
  runTrainAuditCli,
  runVerifyManifestCli,
  type TrainAuditResult,
  videoIdFromPath,
  writeAuditReport,
} from "./train_audit_gate.ts";
import { manifestPathForModel } from "../live_next/model_manifest.ts";

const FIXTURES = new URL("./fixtures/train_audit/", import.meta.url);

async function loadFixture(name: string): Promise<unknown> {
  return JSON.parse(await Deno.readTextFile(new URL(name, FIXTURES)));
}

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function splitManifest(
  train: unknown[],
  val: unknown[],
  test: unknown[] = [],
  extra: Record<string, unknown[]> = {},
): Record<string, unknown> {
  return { splits: { train, val, test, ...extra } };
}

Deno.test("videoIdFromPath groups frames under one recording", () => {
  assertEquals(
    videoIdFromPath("recordings/2026-11-29 07-04-37.mkv"),
    "2026-11-29 07-04-37",
  );
  assertEquals(videoIdFromPath("m1129/frames/0001.jpg"), "m1129");
  assertEquals(
    videoIdFromPath("2026-11-29_07-04-37_000123.jpg"),
    "2026-11-29_07-04-37",
  );
  assertEquals(
    videoIdFromPath("data/train/m0810/frame_000042.png"),
    "m0810",
  );
  // A bare frame name with no recording parent is not a usable identity.
  assertEquals(videoIdFromPath("0001.jpg"), "");
});

Deno.test("clean train/val/test split passes with zero overlap", async () => {
  const result = auditManifest(await loadFixture("clean.json"), {
    source: "clean.json",
  });
  assertEquals(result.mode, "split");
  assertEquals(result.verdict, "pass");
  assertEquals(result.exit_code, 0);
  assertEquals(result.conflicts, []);
  assertEquals(result.checked_entries, 4);
  assertEquals(result.checked_videos, 4);
});

Deno.test("same recording in train and val fails and names the video_id", async () => {
  const result = auditManifest(await loadFixture("leak_train_val.json"));
  assertEquals(result.verdict, "fail");
  assertEquals(result.exit_code, 1);
  assertEquals(result.conflicts.length, 1);
  assertEquals(result.conflicts[0].video_id, "2026-11-29_07-04-37");
  assertEquals(result.conflicts[0].splits, ["train", "val"]);
  assertEquals(result.conflicts[0].kind, "train_eval");
});

Deno.test("content hash catches a renamed recording across splits", () => {
  const result = auditManifest(splitManifest(
    [{ path: "recordings/m1129.mkv", sha256: HASH_A }],
    [{ path: "elsewhere/renamed-capture.mkv", content_sha256: HASH_B }],
    [{ path: "test/renamed.mkv", content_sha256: HASH_A }],
  ));
  assertEquals(result.verdict, "fail");
  assertEquals(result.conflicts.length, 1);
  assertEquals(result.conflicts[0].video_id, `sha256:${HASH_A}`);
  assertEquals(result.conflicts[0].splits, ["train", "test"]);
});

Deno.test("val/test overlap and train/eval overlap are both leaks", () => {
  const evalOverlap = auditManifest(splitManifest(
    [{ video_id: "m1" }],
    [{ video_id: "m2" }],
    [{ video_id: "m2" }],
  ));
  assertEquals(evalOverlap.verdict, "fail");
  assertEquals(evalOverlap.conflicts[0].kind, "eval_eval");
  assertEquals(evalOverlap.conflicts[0].splits, ["val", "test"]);

  const trainEval = auditManifest(splitManifest(
    [{ video_id: "m1" }],
    [],
    [],
    { eval: [{ video_id: "m1" }] },
  ));
  assertEquals(trainEval.verdict, "fail");
  assertEquals(trainEval.conflicts[0].kind, "train_eval");
  assertEquals(trainEval.conflicts[0].splits, ["train", "eval"]);
});

Deno.test("missing or empty eval split is incomplete, never a pass", () => {
  const missing = auditManifest({ splits: { train: [{ video_id: "m1" }] } });
  assertEquals(missing.verdict, "incomplete");
  assertEquals(missing.exit_code, 2);
  assert(missing.errors.some((error) => error.includes("val/test/eval")));

  const empty = auditManifest(splitManifest(
    [{ video_id: "m1" }],
    [],
    [{ video_id: "m2" }],
  ));
  assertEquals(empty.verdict, "incomplete");
  assertEquals(empty.exit_code, 2);
  assert(empty.errors.some((error) => error.includes("val")));
});

Deno.test("malformed entries are reported instead of silently passing", () => {
  const parsed = parseDatasetManifest({
    splits: { train: [{ frame: "unidentified/0001.jpg" }], val: ["m2"] },
  });
  assert(parsed.errors.some((error) => error.includes("video_id")));
  const result = auditManifest({
    splits: { train: [{ frame: "unidentified/0001.jpg" }], val: ["m2"] },
  });
  assertEquals(result.verdict, "incomplete");
  assertEquals(result.exit_code, 2);
});

Deno.test("recording-level K-fold hold-out passes when folds partition videos", async () => {
  const result = auditManifest(await loadFixture("fold_holdout.json"));
  assertEquals(result.mode, "kfold");
  assertEquals(result.verdict, "pass");
  assertEquals(result.exit_code, 0);
  assertEquals(result.conflicts, []);
  assertEquals(result.fold_conflicts, []);
  assertEquals(result.checked_videos, 4);
});

Deno.test("the same recording in two folds fails K-fold validation", () => {
  const result = auditManifest({
    videos: ["m1", "m2", "m3"],
    folds: [
      { name: "fold_0", val: [{ video_id: "m1" }] },
      { name: "fold_1", val: [{ video_id: "m1" }, { video_id: "m2" }] },
      { name: "fold_2", val: [{ video_id: "m3" }] },
    ],
  });
  assertEquals(result.verdict, "fail");
  assertEquals(result.exit_code, 1);
  const leak = result.fold_conflicts.find((issue) =>
    issue.code === "video_in_multiple_folds"
  );
  assert(leak, "expected a cross-fold leak");
  assertEquals(leak?.video_id, "m1");
  assertEquals(leak?.folds, ["fold_0", "fold_1"]);
});

Deno.test("an unassigned video makes the K-fold split incomplete", () => {
  const result = auditManifest({
    videos: ["m1", "m2", "m3"],
    folds: [
      { name: "fold_0", val: [{ video_id: "m1" }] },
      { name: "fold_1", val: [{ video_id: "m2" }] },
    ],
  });
  assertEquals(result.verdict, "incomplete");
  assertEquals(result.exit_code, 2);
  assert(
    result.fold_conflicts.some((issue) =>
      issue.code === "video_unassigned_to_fold" && issue.video_id === "m3"
    ),
  );
});

Deno.test("explicit fold train lists may not contain their own val videos", () => {
  const result = auditManifest({
    videos: ["m1", "m2"],
    folds: [
      {
        name: "fold_0",
        train: [{ video_id: "m1" }, { video_id: "m2" }],
        val: [{ video_id: "m1" }],
      },
    ],
  });
  assertEquals(result.verdict, "fail");
  assertEquals(result.exit_code, 1);
  assertEquals(result.conflicts[0].video_id, "m1");
});

Deno.test("CLI writes a failing report and exits non-zero on leakage", async () => {
  const dir = await Deno.makeTempDir({ prefix: "train-audit-" });
  try {
    const manifest = join(dir, "leak.json");
    await Deno.writeTextFile(
      manifest,
      JSON.stringify(await loadFixture("leak_train_val.json")),
    );
    const out = join(dir, "report.json");
    const code = await runTrainAuditCli([
      "--manifest",
      manifest,
      "--out",
      out,
    ]);
    assertEquals(code, 1);
    const report = JSON.parse(await Deno.readTextFile(out)) as TrainAuditResult;
    assertEquals(report.verdict, "fail");
    assertEquals(report.exit_code, 1);
    assertEquals(report.conflicts[0].video_id, "2026-11-29_07-04-37");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("CLI returns 2 for invalid JSON and never reports a pass", async () => {
  const dir = await Deno.makeTempDir({ prefix: "train-audit-bad-" });
  try {
    const manifest = join(dir, "broken.json");
    await Deno.writeTextFile(manifest, "{ not json");
    const out = join(dir, "report.json");
    const code = await runTrainAuditCli([
      "--manifest",
      manifest,
      "--out",
      out,
    ]);
    assertEquals(code, 2);
    const report = JSON.parse(await Deno.readTextFile(out)) as TrainAuditResult;
    assertEquals(report.verdict, "incomplete");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("writeAuditReport refuses a pass row that carries conflicts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "train-audit-writer-" });
  try {
    const pass = auditManifest(await loadFixture("clean.json"));
    const tampered: TrainAuditResult = {
      ...pass,
      conflicts: [{
        kind: "train_eval",
        video_id: "m1",
        splits: ["train", "val"],
      }],
    };
    try {
      await writeAuditReport(join(dir, "bad.json"), tampered);
      fail("expected the writer to reject a passing report with conflicts");
    } catch (error) {
      assert(
        error instanceof Error &&
          error.message.includes("passing audit report"),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Model artifact manifest signing / verification
// ---------------------------------------------------------------------------

const MANIFEST_INPUT = { width: 960, height: 576 } as const;

async function cleanAudit(): Promise<TrainAuditResult> {
  return auditManifest(await loadFixture("clean.json"));
}

Deno.test("emit-manifest builds a manifest only from a fully green audit chain", async () => {
  const dir = await Deno.makeTempDir({ prefix: "manifest-sign-" });
  try {
    const onnxPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(onnxPath, "fake-onnx-export");
    const result = await buildModelManifest({
      audit: await cleanAudit(),
      report: await loadFixture("report_complete.json"),
      smoke: { values: [0, 0.25, 1] },
      onnxPath,
      modelId: "assist-yolo-v4",
      input: MANIFEST_INPUT,
    });
    assert(result.ok, JSON.stringify(result));
    if (!result.ok) return;
    assertEquals(result.manifest.schema_version, 1);
    assertEquals(result.manifest.model_id, "assist-yolo-v4");
    assertEquals(result.manifest.input.width, 960);
    assertEquals(result.manifest.input.height, 576);
    assertEquals(result.manifest.output.finite_smoke_passed, true);
    assertEquals(result.manifest.audit.zero_leakage, true);
    assertEquals(result.manifest.audit.audit_passed, true);
    assertEquals(result.manifest.audit.holdout_precision, 0.94);
    assertEquals(result.manifest.audit.holdout_recall, 0.91);
    assertEquals(result.manifest.onnx_sha256.length, 64);
    assertEquals(result.onnxSha256, result.manifest.onnx_sha256);
    assertEquals(result.manifest.audit.train_video_ids_hash.length, 64);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("emit-manifest rejects leakage, incomplete reports, low precision and NaN smoke", async () => {
  const dir = await Deno.makeTempDir({ prefix: "manifest-block-" });
  try {
    const onnxPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(onnxPath, "fake-onnx-export");
    const complete = await loadFixture("report_complete.json");

    const leak = await buildModelManifest({
      audit: auditManifest(await loadFixture("leak_train_val.json")),
      report: complete,
      smoke: { values: [0, 1] },
      onnxPath,
      modelId: "assist-yolo-v4",
      input: MANIFEST_INPUT,
    });
    assert(!leak.ok);
    if (!leak.ok) {
      assert(leak.issues.some((issue) => issue.code === "audit.not_passed"));
      assert(leak.issues.some((issue) => issue.code === "audit.conflicts"));
    }

    const incomplete = await buildModelManifest({
      audit: await cleanAudit(),
      report: await loadFixture("report_incomplete.json"),
      smoke: { values: [0, 1] },
      onnxPath,
      modelId: "assist-yolo-v4",
      input: MANIFEST_INPUT,
    });
    assert(!incomplete.ok);
    if (!incomplete.ok) {
      assert(
        incomplete.issues.some((issue) => issue.code === "report.inadmissible"),
      );
    }

    const lowPrecision = await buildModelManifest({
      audit: await cleanAudit(),
      report: complete,
      smoke: { values: [0, 1] },
      onnxPath,
      modelId: "assist-yolo-v4",
      input: MANIFEST_INPUT,
      minPrecision: 0.99,
    });
    assert(!lowPrecision.ok);
    if (!lowPrecision.ok) {
      assert(
        lowPrecision.issues.some((issue) =>
          issue.code === "report.precision_below_threshold"
        ),
      );
    }

    const nanSmoke = await buildModelManifest({
      audit: await cleanAudit(),
      report: complete,
      smoke: { values: [0, Number.NaN, Number.POSITIVE_INFINITY] },
      onnxPath,
      modelId: "assist-yolo-v4",
      input: MANIFEST_INPUT,
    });
    assert(!nanSmoke.ok);
    if (!nanSmoke.ok) {
      assert(
        nanSmoke.issues.some((issue) => issue.code === "smoke.not_passed"),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("finite smoke accepts raw values or an explicit upstream verdict", () => {
  assertEquals(evaluateFiniteSmoke({ values: [0, 1] }).passed, true);
  assertEquals(evaluateFiniteSmoke({ data: [0, Number.NaN] }).passed, false);
  assertEquals(
    evaluateFiniteSmoke({ finite_smoke_passed: true }).passed,
    true,
  );
  assertEquals(
    evaluateFiniteSmoke({ finite_smoke_passed: false }).passed,
    false,
  );
  assertEquals(evaluateFiniteSmoke({}).passed, false);
});

Deno.test("CLI signs, re-verifies and detects a tampered ONNX", async () => {
  const dir = await Deno.makeTempDir({ prefix: "manifest-cli-" });
  try {
    const auditPath = join(dir, "audit.json");
    const reportPath = join(dir, "report.json");
    const smokePath = join(dir, "smoke.json");
    const onnxPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(auditPath, JSON.stringify(await cleanAudit()));
    await Deno.writeTextFile(
      reportPath,
      JSON.stringify(await loadFixture("report_complete.json")),
    );
    await Deno.writeTextFile(smokePath, JSON.stringify({ values: [0, 1] }));
    await Deno.writeTextFile(onnxPath, "fake-onnx-export");

    const emit = await runEmitManifestCli([
      "--audit",
      auditPath,
      "--report",
      reportPath,
      "--smoke",
      smokePath,
      "--onnx",
      onnxPath,
      "--model-id",
      "assist-yolo-v4",
      "--input-width",
      "960",
      "--input-height",
      "576",
    ]);
    assertEquals(emit, 0);
    const manifestPath = manifestPathForModel(onnxPath);
    const manifest = JSON.parse(await Deno.readTextFile(manifestPath)) as {
      input: { width: number; height: number };
      output: { finite_smoke_passed: boolean };
      audit: { zero_leakage: boolean; audit_passed: boolean };
    };
    assertEquals(manifest.input.width, 960);
    assertEquals(manifest.output.finite_smoke_passed, true);
    assertEquals(manifest.audit.zero_leakage, true);
    assertEquals(manifest.audit.audit_passed, true);

    assertEquals(
      await runVerifyManifestCli([
        "--manifest",
        manifestPath,
        "--onnx",
        onnxPath,
      ]),
      0,
    );

    // A stale re-export no longer matches the signed bytes.
    await Deno.writeTextFile(onnxPath, "different-onnx-export");
    assertEquals(
      await runVerifyManifestCli([
        "--manifest",
        manifestPath,
        "--onnx",
        onnxPath,
      ]),
      1,
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("CLI refuses a manifest outside the model directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "manifest-loc-" });
  const other = await Deno.makeTempDir({ prefix: "manifest-other-" });
  try {
    const auditPath = join(dir, "audit.json");
    const reportPath = join(dir, "report.json");
    const smokePath = join(dir, "smoke.json");
    const onnxPath = join(dir, "assist-yolo.onnx");
    await Deno.writeTextFile(auditPath, JSON.stringify(await cleanAudit()));
    await Deno.writeTextFile(
      reportPath,
      JSON.stringify(await loadFixture("report_complete.json")),
    );
    await Deno.writeTextFile(smokePath, JSON.stringify({ values: [0, 1] }));
    await Deno.writeTextFile(onnxPath, "fake-onnx-export");

    const code = await runEmitManifestCli([
      "--audit",
      auditPath,
      "--report",
      reportPath,
      "--smoke",
      smokePath,
      "--onnx",
      onnxPath,
      "--out",
      join(other, "assist-yolo.manifest.json"),
      "--model-id",
      "assist-yolo-v4",
      "--input-width",
      "960",
      "--input-height",
      "576",
    ]);
    assertEquals(code, 2);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
    await Deno.remove(other, { recursive: true }).catch(() => undefined);
  }
});
