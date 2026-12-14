import { assert, assertEquals, fail } from "../../dev_deps.ts";
import { join } from "node:path";
import {
  assertFiniteTensor,
  checkFiniteTensor,
  fileSha256,
  isManifestPathBesideModel,
  loadVerifiedModelManifest,
  manifestPathForModel,
  type ModelManifest,
  ModelManifestError,
  NonFiniteModelOutputError,
  normalizeModelTask,
  parseModelManifest,
  sha256Hex,
  videoIdsHash,
  yoloOutputAttributes,
} from "./model_manifest.ts";

const HASH_TRAIN = "b".repeat(64);
const HASH_EVAL = "c".repeat(64);

function rawManifest(
  onnxSha256: string,
  overrides: {
    zero_leakage?: boolean;
    audit_passed?: boolean;
    finite_smoke_passed?: boolean;
    task?: string;
    classes?: number;
    min_confidence?: number;
  } = {},
): ModelManifest {
  return {
    schema_version: 1,
    model_id: "assist-yolo-v4",
    task: overrides.task ?? "assist-marker",
    onnx_sha256: onnxSha256,
    input: {
      width: 960,
      height: 576,
      channels: 3,
      layout: "nchw",
      color_space: "rgb",
      normalize: { scale: 1 / 255, mean: [0, 0, 0], std: [1, 1, 1] },
    },
    output: {
      format: "yolo-v8-attributes",
      classes: overrides.classes ?? 2,
      min_confidence: overrides.min_confidence ?? 0.35,
      finite_smoke_passed: overrides.finite_smoke_passed ?? true,
    },
    audit: {
      gate_version: 1,
      train_video_ids_hash: HASH_TRAIN,
      eval_video_ids_hash: HASH_EVAL,
      zero_leakage: overrides.zero_leakage ?? true,
      split_strategy: "recording-holdout",
      holdout_precision: 0.94,
      holdout_recall: 0.91,
      audit_passed: overrides.audit_passed ?? true,
    },
  };
}

async function withModel(
  fn: (dir: string, modelPath: string, manifestPath: string) => Promise<void>,
  options: {
    manifest?: (sha: string) => unknown;
    manifestText?: string;
    writeManifest?: boolean;
  } = {},
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "model-manifest-" });
  try {
    const modelPath = join(dir, "assist-yolo.onnx");
    const manifestPath = manifestPathForModel(modelPath);
    await Deno.writeTextFile(modelPath, "fake-onnx-bytes");
    if (options.writeManifest !== false) {
      const sha = await fileSha256(modelPath);
      const text = options.manifestText ?? JSON.stringify(
        (options.manifest ?? rawManifest)(sha),
        null,
        2,
      );
      await Deno.writeTextFile(manifestPath, text);
    }
    await fn(dir, modelPath, manifestPath);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
}

async function expectManifestError(
  promise: Promise<unknown>,
  code: ModelManifestError["code"],
): Promise<ModelManifestError> {
  try {
    await promise;
    fail(`expected ModelManifestError ${code}`);
  } catch (error) {
    assert(error instanceof ModelManifestError, `got ${error}`);
    assertEquals(error.code, code);
    return error;
  }
}

Deno.test("manifest path sits beside the model as <model>.manifest.json", () => {
  assertEquals(
    manifestPathForModel("/models/assist-yolo.onnx"),
    "/models/assist-yolo.manifest.json",
  );
  assertEquals(
    isManifestPathBesideModel(
      "/models/assist-yolo.onnx",
      "/models/assist-yolo.manifest.json",
    ),
    true,
  );
  assertEquals(
    isManifestPathBesideModel(
      "/models/assist-yolo.onnx",
      "/other/assist-yolo.manifest.json",
    ),
    false,
  );
});

Deno.test("manifest parser accepts the full contract and rejects bad geometry", () => {
  const manifest = parseModelManifest(rawManifest("a".repeat(64)));
  assertEquals(manifest.input.width, 960);
  assertEquals(manifest.input.height, 576);
  assertEquals(manifest.output.finite_smoke_passed, true);
  assertEquals(manifest.audit.zero_leakage, true);

  for (
    const [label, mutate] of [
      ["width", (m: ModelManifest) => (m.input.width = 0)],
      ["layout", (m: ModelManifest) => (m.input.layout = "xyz" as never)],
      ["normalize", (m: ModelManifest) => (m.input.normalize.std = [1])],
      ["format", (m: ModelManifest) => (m.output.format = "wat" as never)],
      ["hash", (m: ModelManifest) => (m.onnx_sha256 = "deadbeef")],
    ] as const
  ) {
    const bad = rawManifest("a".repeat(64));
    mutate(bad);
    try {
      parseModelManifest(bad);
      fail(`expected ${label} to be rejected`);
    } catch (error) {
      assert(error instanceof ModelManifestError);
      assertEquals(error.code, "manifest_invalid");
    }
  }
});

Deno.test("manifest parser admits a single-class YOLO v8 output contract", () => {
  // SpaceTB v8 exports one `assist_marker` class: 4 box attributes + 1 score.
  const single = parseModelManifest(
    rawManifest("a".repeat(64), { classes: 1, min_confidence: 0.45 }),
  );
  assertEquals(single.output.classes, 1);
  assertEquals(single.output.min_confidence, 0.45);
  assertEquals(yoloOutputAttributes(single.output.classes), 5);
  assertEquals(yoloOutputAttributes(2), 6);
  for (const classes of [0, -1, 1.5]) {
    try {
      yoloOutputAttributes(classes);
      fail(`expected yoloOutputAttributes(${classes}) to throw`);
    } catch (error) {
      assert(error instanceof RangeError);
    }
  }
});

Deno.test("sha256 and recording-id digests are stable and order independent", async () => {
  assertEquals(
    await sha256Hex(new TextEncoder().encode("")),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  const a = await videoIdsHash(["m2", "m1", "m2"]);
  const b = await videoIdsHash(["m1", "m2"]);
  assertEquals(a, b);
  assertEquals(a.length, 64);
});

Deno.test("finite tensor guard counts NaN and Infinity and throws", () => {
  const ok = checkFiniteTensor([0, 0.5, 1]);
  assertEquals(ok.finite, true);
  assertEquals(ok.nonFinite, 0);

  const bad = checkFiniteTensor([0, Number.NaN, Number.POSITIVE_INFINITY, 1]);
  assertEquals(bad.finite, false);
  assertEquals(bad.nonFinite, 2);
  assertEquals(bad.firstIndex, 1);
  try {
    assertFiniteTensor([1, Number.NaN, 2], "assist-yolo-v4");
    fail("expected the non-finite guard to throw");
  } catch (error) {
    assert(error instanceof NonFiniteModelOutputError);
    assertEquals(error.nonFinite, 1);
    assertEquals(error.total, 3);
    assertEquals(error.modelId, "assist-yolo-v4");
  }
});

Deno.test("verified manifest loads when the ONNX hash and every gate are green", async () => {
  await withModel(async (_dir, modelPath, manifestPath) => {
    const loaded = await loadVerifiedModelManifest({ modelPath });
    assertEquals(loaded.verified, true);
    assertEquals(loaded.manifestPath, manifestPath);
    assertEquals(loaded.manifest?.input.width, 960);
    assertEquals(loaded.onnxSha256.length, 64);
    assertEquals(loaded.skipped, []);
  });
});

Deno.test("a missing manifest refuses an otherwise valid ONNX", async () => {
  await withModel(async (_dir, modelPath) => {
    await expectManifestError(
      loadVerifiedModelManifest({ modelPath }),
      "manifest_missing",
    );
  }, { writeManifest: false });
});

Deno.test("a tampered hash or a stale export is rejected", async () => {
  await withModel(async (_dir, modelPath) => {
    const error = await expectManifestError(
      loadVerifiedModelManifest({ modelPath }),
      "onnx_sha256_mismatch",
    );
    assert(error.details.expected !== error.details.actual);
  }, { manifest: () => rawManifest("d".repeat(64)) });
});

Deno.test("zero_leakage / audit / finite-smoke false each block admission", async () => {
  await withModel(async (_dir, modelPath) => {
    await expectManifestError(
      loadVerifiedModelManifest({ modelPath }),
      "zero_leakage_violation",
    );
  }, { manifest: (sha) => rawManifest(sha, { zero_leakage: false }) });

  await withModel(async (_dir, modelPath) => {
    await expectManifestError(
      loadVerifiedModelManifest({ modelPath }),
      "audit_not_passed",
    );
  }, { manifest: (sha) => rawManifest(sha, { audit_passed: false }) });

  await withModel(async (_dir, modelPath) => {
    await expectManifestError(
      loadVerifiedModelManifest({ modelPath }),
      "finite_smoke_not_passed",
    );
  }, { manifest: (sha) => rawManifest(sha, { finite_smoke_passed: false }) });
});

Deno.test("task ids match across separators", async () => {
  assertEquals(normalizeModelTask("assist_marker"), "assist-marker");
  assertEquals(normalizeModelTask(" Assist Marker "), "assist-marker");
  assertEquals(normalizeModelTask("assist-marker"), "assist-marker");
  assertEquals(normalizeModelTask("HUD_State"), "hud-state");
  // SpaceTB's export writes the class name `assist_marker`; the runtime asks
  // for `assist-marker`.  Same detector, so the loader must admit it.
  await withModel(async (_dir, modelPath) => {
    const loaded = await loadVerifiedModelManifest({
      modelPath,
      expectedTask: "assist-marker",
    });
    assertEquals(loaded.verified, true);
    assertEquals(loaded.manifest?.task, "assist_marker");
  }, { manifest: (sha) => rawManifest(sha, { task: "assist_marker" }) });
});

Deno.test("a manifest for another task is never reused", async () => {
  await withModel(async (_dir, modelPath) => {
    await expectManifestError(
      loadVerifiedModelManifest({
        modelPath,
        expectedTask: "assist-marker",
      }),
      "unsupported_model_contract",
    );
  }, { manifest: (sha) => rawManifest(sha, { task: "hud-state" }) });
});

Deno.test("unreadable or structurally invalid manifests fail closed", async () => {
  await withModel(async (_dir, modelPath) => {
    await expectManifestError(
      loadVerifiedModelManifest({ modelPath }),
      "manifest_unreadable",
    );
  }, { manifestText: "{ not json" });

  await withModel(async (_dir, modelPath) => {
    const error = await expectManifestError(
      loadVerifiedModelManifest({ modelPath }),
      "manifest_invalid",
    );
    assert((error.details.issues ?? []).length > 0);
  }, { manifest: () => ({ schema_version: 1 }) });
});

Deno.test("dev escape hatch skips admission but never claims verification", async () => {
  await withModel(async (_dir, modelPath) => {
    const loaded = await loadVerifiedModelManifest({
      modelPath,
      allowUnverified: true,
    });
    assertEquals(loaded.verified, false);
    assertEquals(loaded.manifest, null);
    assert(loaded.skipped.includes("manifest_missing"));
  }, { writeManifest: false });

  await withModel(async (_dir, modelPath) => {
    const loaded = await loadVerifiedModelManifest({
      modelPath,
      allowUnverified: true,
    });
    assertEquals(loaded.verified, false);
    assert(loaded.skipped.includes("onnx_sha256_mismatch"));
    assertEquals(loaded.manifest?.model_id, "assist-yolo-v4");
  }, { manifest: () => rawManifest("e".repeat(64)) });
});
