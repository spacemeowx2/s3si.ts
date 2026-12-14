/**
 * The manifest schema contract, tested from both ends.
 *
 * `video-analyzer/schemas/model_manifest.schema.json` is the single authority
 * for `<model>.manifest.json`.  The TypeScript loader cannot read a JSON file at
 * runtime (it ships inside the live bundle), so the two are bound here instead:
 * every constant and bound the loader enforces is asserted against the schema.
 * Adding a field, renaming the task, or moving a numeric limit on one side now
 * fails this test — which is the whole point of D0 (the export wrote
 * `assist_marker`, the runtime compared against `assist-marker`, and 30
 * detections became 1 assist).
 *
 * The Python exporter helper (`schemas/model_manifest.py`) reads the same file
 * at import time, so it cannot drift by construction.
 */
import { assert, assertEquals } from "../../dev_deps.ts";
import {
  isSupportedModelTask,
  MODEL_COLOR_SPACES,
  MODEL_INPUT_LAYOUTS,
  MODEL_MANIFEST_LIMITS,
  MODEL_MANIFEST_SCHEMA_VERSION,
  MODEL_MANIFEST_TASK_CANONICAL,
  MODEL_MANIFEST_TASK_PATTERN,
  MODEL_OUTPUT_FORMATS,
  type ModelManifest,
  ModelManifestError,
  normalizeModelTask,
  parseModelManifest,
} from "./model_manifest.ts";

type Json = Record<string, unknown>;

const SCHEMA_URL = new URL(
  "../schemas/model_manifest.schema.json",
  import.meta.url,
);
const SCHEMA: Json = JSON.parse(await Deno.readTextFile(SCHEMA_URL));
const PROPS = SCHEMA.properties as Record<string, Json>;
const INPUT = PROPS.input.properties as Record<string, Json>;
const OUTPUT = PROPS.output.properties as Record<string, Json>;
const AUDIT = PROPS.audit.properties as Record<string, Json>;
const NORMALIZE = INPUT.normalize.properties as Record<string, Json>;

const SHA = "a".repeat(64);

function validManifest(overrides: Partial<ModelManifest> = {}): Json {
  return {
    schema_version: MODEL_MANIFEST_SCHEMA_VERSION,
    model_id: "assist-yolo-v8-c1",
    task: MODEL_MANIFEST_TASK_CANONICAL,
    onnx_sha256: SHA,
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
      classes: 1,
      min_confidence: 0.45,
      finite_smoke_passed: true,
    },
    audit: {
      gate_version: 1,
      train_video_ids_hash: SHA,
      eval_video_ids_hash: SHA,
      zero_leakage: true,
      split_strategy: "recording-holdout",
      holdout_precision: 0.94,
      holdout_recall: 0.91,
      audit_passed: true,
    },
    ...overrides,
  };
}

Deno.test("manifest schema: the required fields are the loader's fields", () => {
  assertEquals(
    [...(SCHEMA.required as string[])].sort(),
    [
      "audit",
      "input",
      "model_id",
      "onnx_sha256",
      "output",
      "task",
      "schema_version",
    ]
      .sort(),
  );
  assertEquals(PROPS.schema_version.const, MODEL_MANIFEST_SCHEMA_VERSION);
  assertEquals(
    [...(PROPS.input.required as string[])].sort(),
    ["channels", "color_space", "height", "layout", "normalize", "width"]
      .sort(),
  );
  assertEquals(
    [...(PROPS.output.required as string[])].sort(),
    ["classes", "finite_smoke_passed", "format", "min_confidence"].sort(),
  );
  assertEquals(
    [...(PROPS.audit.required as string[])].sort(),
    [
      "audit_passed",
      "eval_video_ids_hash",
      "gate_version",
      "holdout_precision",
      "holdout_recall",
      "split_strategy",
      "train_video_ids_hash",
      "zero_leakage",
    ].sort(),
  );
});

Deno.test("manifest schema: the task contract is one canonical id", () => {
  assertEquals(PROPS.task.default, MODEL_MANIFEST_TASK_CANONICAL);
  assertEquals(PROPS.task.pattern, MODEL_MANIFEST_TASK_PATTERN.source);
  assert((PROPS.task.examples as string[]).includes("assist_marker"));
});

Deno.test("manifest schema: enums and bounds match the loader", () => {
  assertEquals(INPUT.layout.enum, [...MODEL_INPUT_LAYOUTS]);
  assertEquals(INPUT.color_space.enum, [...MODEL_COLOR_SPACES]);
  assertEquals(OUTPUT.format.enum, [...MODEL_OUTPUT_FORMATS]);
  assertEquals(INPUT.width.minimum, MODEL_MANIFEST_LIMITS.input.minSize);
  assertEquals(INPUT.height.minimum, MODEL_MANIFEST_LIMITS.input.minSize);
  assertEquals(INPUT.channels.minimum, MODEL_MANIFEST_LIMITS.input.channelsMin);
  assertEquals(INPUT.channels.maximum, MODEL_MANIFEST_LIMITS.input.channelsMax);
  assertEquals(OUTPUT.classes.minimum, MODEL_MANIFEST_LIMITS.output.classesMin);
  assertEquals(OUTPUT.classes.maximum, MODEL_MANIFEST_LIMITS.output.classesMax);
  assertEquals(OUTPUT.min_confidence.minimum, 0);
  assertEquals(OUTPUT.min_confidence.maximum, 1);
  assertEquals(
    AUDIT.gate_version.minimum,
    MODEL_MANIFEST_LIMITS.audit.gateVersionMin,
  );
  assertEquals(AUDIT.holdout_precision.minimum, 0);
  assertEquals(AUDIT.holdout_precision.maximum, 1);
  assertEquals(AUDIT.holdout_recall.minimum, 0);
  assertEquals(AUDIT.holdout_recall.maximum, 1);
  assertEquals(NORMALIZE.scale.exclusiveMinimum, 0);
  assertEquals(
    (NORMALIZE.std.items as Json).exclusiveMinimum,
    0,
  );
  assertEquals(INPUT.width.type, "integer");
  assertEquals(OUTPUT.classes.type, "integer");
});

Deno.test("manifest schema: the canonical task id is what the runtime asks for", () => {
  // The detector asks for the canonical id; a manifest written by the schema's
  // default must satisfy that comparison without any folding at all.
  assertEquals(
    normalizeModelTask(MODEL_MANIFEST_TASK_CANONICAL),
    MODEL_MANIFEST_TASK_CANONICAL,
  );
  assertEquals(isSupportedModelTask(MODEL_MANIFEST_TASK_CANONICAL), true);
  // The legacy class name is normalised, not rejected: already-exported SpaceTB
  // artifacts must keep loading.
  assertEquals(isSupportedModelTask("assist_marker"), true);
  assertEquals(isSupportedModelTask("Assist Marker"), true);
  assertEquals(isSupportedModelTask("hud-state"), false);
  assertEquals(isSupportedModelTask("assist-marker-v2"), false);
  assertEquals(isSupportedModelTask(""), false);
});

Deno.test("manifest schema: the loader accepts exactly the schema's task forms", () => {
  const parsed = parseModelManifest(validManifest());
  assertEquals(parsed.task, MODEL_MANIFEST_TASK_CANONICAL);

  const legacy = parseModelManifest(
    validManifest({ task: "assist_marker" }),
  );
  assertEquals(normalizeModelTask(legacy.task), MODEL_MANIFEST_TASK_CANONICAL);

  // A manifest for another model is refused by the parser itself, so a caller
  // that forgets `expectedTask` cannot load the wrong artifact.
  try {
    parseModelManifest(validManifest({ task: "hud-state" }));
  } catch (error) {
    assert(error instanceof ModelManifestError);
    assertEquals(error.code, "unsupported_model_contract");
    assertEquals(error.details.expected, MODEL_MANIFEST_TASK_CANONICAL);
    return;
  }
  throw new Error("expected the parser to refuse an unimplemented task");
});

Deno.test("manifest schema: the bounds are enforced, not just declared", () => {
  const cases: Array<[string, Json]> = [
    ["channels", { input: { ...validManifest().input as Json, channels: 5 } }],
    ["classes", { output: { ...validManifest().output as Json, classes: 0 } }],
    ["min_confidence", {
      output: { ...validManifest().output as Json, min_confidence: 1.5 },
    }],
    ["gate_version", {
      audit: { ...validManifest().audit as Json, gate_version: 0 },
    }],
    ["holdout_recall", {
      audit: { ...validManifest().audit as Json, holdout_recall: -0.1 },
    }],
  ];
  for (const [field, override] of cases) {
    try {
      parseModelManifest({ ...validManifest(), ...override });
    } catch (error) {
      assert(error instanceof ModelManifestError);
      assertEquals(error.code, "manifest_invalid", field);
      assert(
        (error.details.issues ?? []).some((issue) => issue.includes(field)),
        `${field}: ${(error.details.issues ?? []).join("; ")}`,
      );
      continue;
    }
    throw new Error(`expected ${field} to be rejected`);
  }
});
