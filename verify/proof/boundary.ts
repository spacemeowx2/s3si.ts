import { isTestFile, isUiFile, normalizePath } from "../classification.ts";
import type { FeatureMap } from "../types.ts";
import type { BoundaryClass, ProofKind } from "./types.ts";

/**
 * Deterministic PR-boundary classifier.
 *
 * The class answers one question: **could CI alone prove this change safe?**
 *
 * - `proven-internal` — pure logic, unit tests, trace replay. Static checks,
 *   `deno test`, the state-machine model and the CDP runtime are a complete
 *   proof, so the normal Tier 1 conditions apply.
 * - `requires-external-evidence` — the change crosses a boundary CI cannot
 *   observe: model inference on real footage, packaged release artifacts, the
 *   visual layer, or an external wire contract. Green unit tests are *not*
 *   evidence here; a structured proof block from the machine that ran the real
 *   thing is (see `verify/proof/evidence.ts`).
 *
 * The classifier is a pure function of `(changed files, FeatureMap)` and the
 * rules below are ordered, first-match-wins. Every rule has a stable id so the
 * PR comment can explain exactly why a boundary was required.
 */

export interface BoundaryRule {
  id: string;
  required: ProofKind[];
  /** Why this rule exists — rendered in the PR comment and the evidence pack. */
  reason: string;
  matches: (path: string, featureMap?: FeatureMap) => boolean;
}

export interface FileBoundary {
  path: string;
  boundary: BoundaryClass;
  required: ProofKind[];
  ruleId: string;
  reason: string;
}

export interface BoundaryReport {
  boundary: BoundaryClass;
  /** Union of every external file's required kinds, sorted. */
  required: ProofKind[];
  files: FileBoundary[];
  externalFiles: string[];
  /** required kind -> external files that demanded it (sorted). */
  byKind: Record<string, string[]>;
  /** rule id -> reason, for the rules that fired. */
  rules: Record<string, string>;
}

function under(path: string, prefix: string): boolean {
  return path === prefix.replace(/\/$/, "") || path.startsWith(prefix);
}

function anyPrefix(prefixes: string[]) {
  return (path: string) => prefixes.some((prefix) => under(path, prefix));
}

const RELEASE_ARTIFACT_PREFIXES = [
  "nix/",
];

const RELEASE_ARTIFACT_EXACT = new Set([
  "flake.nix",
  "flake.lock",
  "gui/CHANGELOG.md",
  "src/constant.ts",
]);

const MODEL_WEIGHT_EXTENSIONS = [
  ".onnx",
  ".onnx.data",
  ".pt",
  ".pth",
  ".tflite",
  ".mlmodel",
];

const MODEL_WEIGHT_PREFIXES = [
  "video-analyzer/models_b4/",
  "video-analyzer/detect/models/",
  "video-analyzer/recognition/models/",
  "video-analyzer/recognition/gold/",
  "video-analyzer/temporal/models/",
];

/** External wire contracts: SplatNet 3 / nxapi / stat.ink payloads. */
const CONTRACT_EXACT = new Set([
  "src/iksmt.ts",
  "src/splatnet3.ts",
  "src/types.ts",
  "src/nsoAppVersion.ts",
]);

const CONTRACT_PREFIXES = [
  "src/exporters/",
  "share-receiver-worker/src/",
];

const isDoc = (path: string) =>
  /(?:^|\/)README[^/]*\.md$/i.test(path) ||
  /^docs\//.test(path) ||
  /^(?:CHANGELOG|LICENSE|CONTRIBUTING)\.md$/i.test(path) ||
  /^gui\/(?:README|CHANGELOG)/i.test(path) ||
  /^video-analyzer\/README\.md$/i.test(path);

export const BOUNDARY_RULES: readonly BoundaryRule[] = [
  {
    id: "test-only",
    required: [],
    reason:
      "Test-only edit: unit tests / fixtures cannot change production behaviour.",
    matches: (path) => isTestFile(path),
  },
  {
    id: "release-artifact",
    required: ["release-audit"],
    reason:
      "Release artifact boundary: nix packaging, release metadata or the version constant ships to users, so the packaged build must be audited.",
    matches: (path) =>
      under(path, "nix/") ||
      RELEASE_ARTIFACT_EXACT.has(path) ||
      RELEASE_ARTIFACT_PREFIXES.some((prefix) => under(path, prefix)),
  },
  {
    id: "model-weights",
    required: ["ab-eval"],
    reason:
      "Model weights boundary: a different ONNX/binary must be exercised on real recordings, not just shape-checked.",
    matches: (path) =>
      MODEL_WEIGHT_PREFIXES.some((prefix) => under(path, prefix)) ||
      MODEL_WEIGHT_EXTENSIONS.some((ext) => path.toLowerCase().endsWith(ext)),
  },
  {
    id: "ui-visual",
    required: ["ui-review"],
    reason:
      "Visual layer boundary: rendering changes need a rendered screenshot review, not a type check.",
    matches: (path, featureMap) => isUiFile(path, featureMap),
  },
  {
    id: "docs",
    required: [],
    reason: "Documentation only: no runtime behaviour changes.",
    matches: (path) => isDoc(path),
  },
  {
    id: "inference-pipeline",
    required: ["ab-eval"],
    reason:
      "Inference pipeline boundary: live_next / schema changes alter what the model sees, so a real-recording AB evaluation is the only honest proof.",
    matches: anyPrefix([
      "video-analyzer/live_next/",
      "video-analyzer/schemas/",
      "video-analyzer/eval/",
      "video-analyzer/classifier/",
      "video-analyzer/detect/",
      "video-analyzer/recognition/",
      "video-analyzer/temporal/",
      "video-analyzer/models_b4/",
    ]),
  },
  {
    id: "external-contract",
    required: ["contract-audit"],
    reason:
      "External contract boundary: SplatNet 3 / nxapi / stat.ink / worker payloads are consumed outside this repo, so the wire format needs a recorded capture or live run.",
    matches: (path) =>
      CONTRACT_EXACT.has(path) ||
      CONTRACT_PREFIXES.some((prefix) => under(path, prefix)),
  },
];

export const INTERNAL_RULE: BoundaryRule = {
  id: "internal-logic",
  required: [],
  reason:
    "Internal logic: static checks, unit tests, the state-machine model and trace replay are a complete proof.",
  matches: () => false,
};

export function classifyFile(
  rawPath: string,
  featureMap?: FeatureMap,
): FileBoundary {
  const path = normalizePath(rawPath);
  const rule =
    BOUNDARY_RULES.find((candidate) => candidate.matches(path, featureMap)) ??
      INTERNAL_RULE;
  return {
    path,
    boundary: rule.required.length > 0
      ? "requires-external-evidence"
      : "proven-internal",
    required: [...rule.required].sort(),
    ruleId: rule.id,
    reason: rule.reason,
  };
}

const KIND_ORDER: ProofKind[] = [
  "ab-eval",
  "release-audit",
  "ui-review",
  "contract-audit",
];

export function classifyBoundary(
  files: Array<string | { path: string }>,
  featureMap?: FeatureMap,
): BoundaryReport {
  const classified: FileBoundary[] = [];
  const seen = new Set<string>();
  for (const entry of files) {
    const raw = typeof entry === "string" ? entry : entry.path;
    const path = normalizePath(raw);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    classified.push(classifyFile(path, featureMap));
  }

  const external = classified.filter((file) =>
    file.boundary === "requires-external-evidence"
  );
  const requiredSet = new Set<ProofKind>();
  const byKind: Record<string, string[]> = {};
  const rules: Record<string, string> = {};
  for (const file of external) {
    rules[file.ruleId] = file.reason;
    for (const kind of file.required) {
      requiredSet.add(kind);
      byKind[kind] = [...(byKind[kind] ?? []), file.path];
    }
  }
  for (const key of Object.keys(byKind)) byKind[key].sort();

  return {
    boundary: requiredSet.size > 0
      ? "requires-external-evidence"
      : "proven-internal",
    required: KIND_ORDER.filter((kind) => requiredSet.has(kind)),
    files: classified,
    externalFiles: external.map((file) => file.path).sort(),
    byKind,
    rules,
  };
}

/**
 * Human-readable one-liner used in CLI output, the evidence pack and the PR
 * comment heading.
 */
export function describeBoundary(report: BoundaryReport): string {
  if (report.boundary === "proven-internal") {
    return "proven-internal (CI checks are a complete proof)";
  }
  return `requires-external-evidence (${report.required.join(", ")})`;
}
