import { assert, assertEquals } from "../../dev_deps.ts";
import { BOUNDARY_RULES, classifyBoundary, classifyFile } from "./boundary.ts";
import type { FeatureMap } from "../types.ts";

const FEATURE_MAP: FeatureMap = {
  version: 1,
  repo: "example/s3si.ts",
  features: [
    {
      id: "analyzer.live-server",
      title: "Live",
      userFacingName: "Live",
      area: "analyzer",
      ownerPaths: ["video-analyzer/live_next/"],
      description: "",
      invariants: [],
      uiSelectors: { hud: "#hud" },
      verifiers: [],
    },
  ],
};

function kindsFor(path: string): string[] {
  return classifyFile(path, FEATURE_MAP).required;
}

Deno.test("boundary: internal logic, tests and docs stay proven-internal", () => {
  for (
    const path of [
      "src/RankTracker.ts",
      "src/utils.ts",
      "s3si.ts",
      "scripts/delete.ts",
      "verify/risk.ts",
      "verify/proof/boundary.test.ts",
      "video-analyzer/live_next/overlay.test.ts",
      "docs/guide.md",
      "README.md",
      "video-analyzer/README.md",
      "CHANGELOG.md",
      "gui/README.md",
    ]
  ) {
    const file = classifyFile(path, FEATURE_MAP);
    assertEquals(file.boundary, "proven-internal", path);
    assertEquals(file.required, [], path);
  }
});

Deno.test("boundary: inference pipeline and model weights need ab-eval", () => {
  for (
    const path of [
      "video-analyzer/live_next/temporal.ts",
      "video-analyzer/live_next/pipeline.ts",
      "video-analyzer/live_next/model_manifest.ts",
      "video-analyzer/schemas/feed.json",
      "video-analyzer/eval/truth_schema.ts",
      "video-analyzer/detect/models/context_mnv3s_512.onnx",
      "video-analyzer/models_b4/icon3_v2.onnx",
      "video-analyzer/recognition/models/timer_digits.onnx.data",
    ]
  ) {
    assertEquals(kindsFor(path), ["ab-eval"], path);
  }
});

Deno.test("boundary: overlay/companion pages are a visual boundary, not inference", () => {
  for (
    const path of [
      "video-analyzer/live_next/overlay.html",
      "video-analyzer/live_next/overlay-layout.ts",
      "video-analyzer/live_next/companion.html",
      "gui/src/App.tsx",
      "gui/src/style.css",
    ]
  ) {
    assertEquals(kindsFor(path), ["ui-review"], path);
  }
});

Deno.test("boundary: feature-map metadata is internal, not a visual boundary", () => {
  assertEquals(kindsFor("verify/feature-map.json"), []);
  assertEquals(
    classifyFile("verify/feature-map.json").boundary,
    "proven-internal",
  );
});

Deno.test("boundary: release artifacts need release-audit", () => {
  for (
    const path of [
      "nix/s3si-gui.nix",
      "nix/release-artifact.json",
      "gui/CHANGELOG.md",
      "src/constant.ts",
      "flake.nix",
      "flake.lock",
    ]
  ) {
    assertEquals(kindsFor(path), ["release-audit"], path);
  }
});

Deno.test("boundary: external wire contracts need contract-audit", () => {
  for (
    const path of [
      "src/splatnet3.ts",
      "src/iksmt.ts",
      "src/types.ts",
      "src/nsoAppVersion.ts",
      "src/exporters/statink.ts",
      "share-receiver-worker/src/index.ts",
    ]
  ) {
    assertEquals(kindsFor(path), ["contract-audit"], path);
  }
});

Deno.test("boundary: PR #167 shape (live_next + new ONNX) requires ab-eval", () => {
  const report = classifyBoundary([
    "video-analyzer/live_next/inference.ts",
    "video-analyzer/live_next/assist_yolo.ts",
    "video-analyzer/detect/models/assist-yolo.onnx",
    "video-analyzer/live_next/assist_yolo.test.ts",
  ], FEATURE_MAP);
  assertEquals(report.boundary, "requires-external-evidence");
  assertEquals(report.required, ["ab-eval"]);
  assertEquals(report.externalFiles, [
    "video-analyzer/detect/models/assist-yolo.onnx",
    "video-analyzer/live_next/assist_yolo.ts",
    "video-analyzer/live_next/inference.ts",
  ]);
  assertEquals(report.byKind["ab-eval"].length, 3);
  assertEquals(report.rules, {
    "model-weights":
      "Model weights boundary: a different ONNX/binary must be exercised on real recordings, not just shape-checked.",
    "inference-pipeline":
      "Inference pipeline boundary: live_next / schema changes alter what the model sees, so a real-recording AB evaluation is the only honest proof.",
  });
});

Deno.test("boundary: PR #163 shape (version constant + changelog + nix) requires release-audit", () => {
  const report = classifyBoundary(
    ["src/constant.ts", "gui/CHANGELOG.md", "nix/release-artifact.json"],
    FEATURE_MAP,
  );
  assertEquals(report.boundary, "requires-external-evidence");
  assertEquals(report.required, ["release-audit"]);
  assertEquals(report.externalFiles, [
    "gui/CHANGELOG.md",
    "nix/release-artifact.json",
    "src/constant.ts",
  ]);
});

Deno.test("boundary: multi-kind PR unions every required proof", () => {
  const report = classifyBoundary([
    "video-analyzer/live_next/temporal.ts",
    "gui/src/style.css",
    "src/splatnet3.ts",
    "src/constant.ts",
    "src/RankTracker.ts",
  ], FEATURE_MAP);
  assertEquals(report.boundary, "requires-external-evidence");
  assertEquals(report.required, [
    "ab-eval",
    "release-audit",
    "ui-review",
    "contract-audit",
  ]);
  assertEquals(report.byKind["ui-review"], ["gui/src/style.css"]);
  assertEquals(report.byKind["contract-audit"], ["src/splatnet3.ts"]);
});

Deno.test("boundary: ordering and duplicates never change the verdict", () => {
  const files = [
    "src/RankTracker.ts",
    "gui/src/style.css",
    "video-analyzer/live_next/temporal.ts",
  ];
  const forward = classifyBoundary(files, FEATURE_MAP);
  const reversed = classifyBoundary([...files].reverse(), FEATURE_MAP);
  const duplicated = classifyBoundary([...files, ...files], FEATURE_MAP);
  assertEquals(forward.required, reversed.required);
  assertEquals(forward.required, duplicated.required);
  assertEquals(forward.files.length, duplicated.files.length);
});

Deno.test("boundary: windows paths normalize before matching", () => {
  const report = classifyBoundary(
    ["video-analyzer\\live_next\\temporal.ts", ".\\gui\\src\\style.css"],
    FEATURE_MAP,
  );
  assertEquals(report.required, ["ab-eval", "ui-review"]);
});

Deno.test("boundary: every rule has a stable id, a reason and sorted kinds", () => {
  const ids = BOUNDARY_RULES.map((rule) => rule.id);
  assertEquals(new Set(ids).size, ids.length);
  for (const rule of BOUNDARY_RULES) {
    assert(rule.reason.length > 10, rule.id);
    assertEquals([...rule.required].sort(), rule.required, rule.id);
  }
});
