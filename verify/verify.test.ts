import { assertEquals } from "../dev_deps.ts";
import { join } from "node:path";

function assert(cond: boolean, msg?: string): void {
  if (!cond) throw new Error(msg ?? "Assertion failed");
}
import {
  auditGuiAtomicDataWriteSource,
  auditGuiSyncWebViewEvalSource,
  auditModelLoadingSource,
  buildBackendTranslator,
  checkCiCjkFonts,
  checkCiMacosPrIsolation,
  checkDetectGoldenGuard,
  checkFixedPartTempFiles,
  checkGuiChangelogUserFacing,
  checkNativeUIArchitecture,
  isSafeLivePath,
} from "./guardrails.ts";
import { runLiveManagerModelCheck } from "./state-machine.ts";
import { loadFeatureMap, mapChangedFilesToFeatures } from "./worktree.ts";

Deno.test("feature map maps changed paths to impacted user features", async () => {
  const fm = await loadFeatureMap();
  assertEquals(
    mapChangedFilesToFeatures([
      "gui/live.go",
      "video-analyzer/live_next/models.ts",
    ], fm),
    ["analyzer.live-server", "gui.live-layout", "gui.live-workspace"],
  );
  assertEquals(
    mapChangedFilesToFeatures(["src/RankTracker.ts"], fm),
    ["cli.uploader"],
  );
});

Deno.test("a native UI checkout uses native visual scenarios, not web DOM", async () => {
  const root = new URL("..", import.meta.url).pathname.replace(
    /^\/([A-Za-z]:)/,
    "$1",
  );
  const native = await Deno.stat(join(root, "gui", "ui_app.go"))
    .then(() => true)
    .catch(() => false);
  if (!native) return;
  const fm = await loadFeatureMap();
  const webGui = (fm.visualGate?.scenarios ?? []).filter((scenario) =>
    scenario.kind === "gui"
  );
  assertEquals(
    webGui,
    [],
    "native UI checkouts must render gui.* scenarios with ui.Tester (kind: native)",
  );
  const nativeScenarios = (fm.visualGate?.scenarios ?? []).filter((scenario) =>
    scenario.kind === "native"
  );
  assert(
    nativeScenarios.length > 0,
    "native UI checkouts need at least one native visual scenario",
  );
});

Deno.test("isSafeLivePath blocks traversal, absolute paths, and Windows drives", () => {
  assert(isSafeLivePath("video-analyzer/live_next/server.ts"));
  assert(isSafeLivePath("models.json"));
  assert(!isSafeLivePath(""));
  assert(!isSafeLivePath("../secret.txt"));
  assert(!isSafeLivePath("video-analyzer/../escape"));
  assert(!isSafeLivePath("/etc/passwd"));
  assert(!isSafeLivePath("C:\\Windows\\cmd.exe"));
  assert(!isSafeLivePath("a//b"));
});

Deno.test("buildBackendTranslator matches exact and parameterized Chinese backend strings", () => {
  const tr = buildBackendTranslator({
    "backend.liveCanceled": "已取消",
    "backend.livePortBusy": "端口 {{port}} 已被占用，请换一个端口",
    "live.title": "实时识别",
  });
  assert(tr.matches("已取消"));
  assert(tr.matches("端口 8765 已被占用，请换一个端口"));
  assert(!tr.matches("实时识别")); // UI key, not backend.*
  assert(!tr.matches("未知的未翻译错误"));
});

Deno.test("checkNativeUIArchitecture rejects a second web frontend", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-native-ui-test-" });
  try {
    await Deno.mkdir(join(tmp, "gui", "src"), { recursive: true });
    await Deno.writeTextFile(
      join(tmp, "gui", "src", "App.tsx"),
      "export const App = () => null;\n",
    );
    await Deno.writeTextFile(
      join(tmp, "gui", "package.json"),
      JSON.stringify({ dependencies: { react: "19.0.0" } }),
    );
    const findings = await checkNativeUIArchitecture(tmp);
    const ids = findings.map((f) => f.ruleId);
    assert(ids.includes("NATIVE-UI-NO-WEB-FRONTEND"));
    assert(ids.includes("NATIVE-UI-NO-WEB-DEPS"));
    assert(ids.includes("NATIVE-UI-NO-TSX"));
    assert(ids.includes("NATIVE-UI-TESTS"));
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("model loading guardrail forbids raw ONNX sessions", () => {
  const bad = `const session = await ort.InferenceSession.create(path, opts);`;
  const findings = auditModelLoadingSource(
    "video-analyzer/live_next/new_detector.ts",
    bad,
  );
  assertEquals(findings.length, 1);
  assertEquals(findings[0].ruleId, "MODEL-MANIFEST-BYPASS");

  const good = `
    const loaded = await loadVerifiedModelManifest({ modelPath: path });
    const session = await ort.InferenceSession.create(loaded.modelPath, opts);
  `;
  assertEquals(
    auditModelLoadingSource(
      "video-analyzer/live_next/new_detector.ts",
      good,
    ).length,
    0,
  );
  // The manifest module itself is the loader, and legacy loaders are tracked
  // in one explicit allowlist instead of silently bypassing the rule.
  assertEquals(
    auditModelLoadingSource(
      "video-analyzer/live_next/model_manifest.ts",
      bad,
    ).length,
    0,
  );
  assertEquals(
    auditModelLoadingSource("video-analyzer/live_next/context.ts", bad).length,
    0,
  );
});

Deno.test("GUI-NO-SYNC-WEBVIEW-EVAL flags direct Page.Eval and allows async timeout helpers/tests", () => {
  const direct =
    `func (a *AppUI) onClick() {\n  _, _ = web.Page().Eval("window.postMessage(1)")\n}\n`;
  const bad = auditGuiSyncWebViewEvalSource("gui/ui_live.go", direct);
  assertEquals(bad.length, 1);
  assertEquals(bad[0].ruleId, "GUI-NO-SYNC-WEBVIEW-EVAL");
  assertEquals(bad[0].line, 2);

  const noTimeout =
    `func (a *AppUI) push() {\n  go func() {\n    _, _ = web.Page().EvalContext(context.Background(), code)\n  }()\n}\n`;
  const noTimeoutFindings = auditGuiSyncWebViewEvalSource(
    "gui/ui_live.go",
    noTimeout,
  );
  assertEquals(noTimeoutFindings.length, 1);
  assertEquals(noTimeoutFindings[0].ruleId, "GUI-NO-SYNC-WEBVIEW-EVAL");

  const helper =
    `func (a *AppUI) pushLayout() {\n  go func() {\n    ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)\n    defer cancel()\n    _, _ = web.Page().EvalContext(ctx, code)\n  }()\n}\n`;
  assertEquals(auditGuiSyncWebViewEvalSource("gui/ui_live.go", helper), []);

  // Only the helper definition is exempt; *_test.go may use Page.Eval directly.
  assertEquals(
    auditGuiSyncWebViewEvalSource("gui/ui_live_test.go", direct),
    [],
  );
  assertEquals(
    auditGuiSyncWebViewEvalSource(
      "gui/ui_live.go",
      `// Page.Eval(code) must not be called synchronously\nfunc (a *AppUI) f() { a.pushLayout() }\n`,
    ),
    [],
  );
});

Deno.test("GUI-ATOMIC-DATA-WRITE flags direct os.WriteFile and allows the atomic helper/tests", () => {
  const direct =
    `func saveProfile(path string, data []byte) error {\n  return os.WriteFile(path, data, 0o600)\n}\n`;
  const bad = auditGuiAtomicDataWriteSource("gui/profile.go", direct);
  assertEquals(bad.length, 1);
  assertEquals(bad[0].ruleId, "GUI-ATOMIC-DATA-WRITE");
  assertEquals(bad[0].line, 2);

  const good =
    `func saveProfile(path string, v any) error {\n  return writeJSONAtomic(path, v, 0o600)\n}\n`;
  assertEquals(auditGuiAtomicDataWriteSource("gui/profile.go", good), []);

  const helper =
    `var writeInPlaceFn = os.WriteFile\n\nfunc writeFileAtomic(path string, data []byte, mode os.FileMode) error {\n  tmp := path + ".tmp"\n  return os.WriteFile(tmp, data, mode)\n}\n`;
  assertEquals(auditGuiAtomicDataWriteSource("gui/util.go", helper), []);

  // Test files are allowed to seed fixtures with os.WriteFile.
  assertEquals(
    auditGuiAtomicDataWriteSource("gui/profile_test.go", direct),
    [],
  );
});

Deno.test("LiveManager BFS model check proves all 7 formal safety invariants", () => {
  const res = runLiveManagerModelCheck();
  assert(
    res.statesExplored > 20,
    `expected >20 states, got ${res.statesExplored}`,
  );
  assert(res.transitionsExplored > 50);
  for (const inv of res.invariants) {
    assert(inv.passed, `${inv.id} failed: ${inv.detail}`);
  }
});

Deno.test("checkFixedPartTempFiles flags static .part paths and allows unique ones", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-part-test-" });
  try {
    await Deno.mkdir(join(tmp, "video-analyzer", "live_next"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(tmp, "video-analyzer", "live_next", "models.ts"),
      "const tmp = `${dest}.part`;\n",
    );
    const bad = await checkFixedPartTempFiles(tmp);
    assertEquals(bad.length, 1);
    assertEquals(bad[0].ruleId, "ANTI-SLOP-FIXED-PART-FILE");

    await Deno.writeTextFile(
      join(tmp, "video-analyzer", "live_next", "models.ts"),
      "const tmp = `${dest}.${crypto.randomUUID()}.part`;\n",
    );
    const good = await checkFixedPartTempFiles(tmp);
    assertEquals(good.length, 0);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("workflows that capture screenshots must install CJK fonts", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-ci-fonts-" });
  const dir = join(root, ".github", "workflows");
  await Deno.mkdir(dir, { recursive: true });
  try {
    await Deno.writeTextFile(
      join(dir, "shots.yaml"),
      `name: Shots
on: [pull_request]
jobs:
  evidence:
    runs-on: ubuntu-latest
    steps:
      - run: deno task verify:ui --json > report.json
      - run: deno task verify:runtime --out artifacts/e2e
`,
    );
    await Deno.writeTextFile(
      join(dir, "unit.yaml"),
      `name: Unit
on: [pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: deno task verify:self
`,
    );
    const missing = await checkCiCjkFonts(root);
    assertEquals(missing.length, 1);
    assertEquals(missing[0].ruleId, "CI-CJK-FONTS");
    assertEquals(missing[0].severity, "error");
    assertEquals(missing[0].file, ".github/workflows/shots.yaml");
    assertEquals(missing[0].line, 4);

    await Deno.writeTextFile(
      join(dir, "shots.yaml"),
      `name: Shots
on: [pull_request]
jobs:
  evidence:
    runs-on: ubuntu-latest
    steps:
      - name: Install CJK fonts
        run: sudo apt-get install -y --no-install-recommends fonts-noto-cjk
      - run: deno task verify:ui --json > report.json
  independent:
    runs-on: ubuntu-latest
    steps:
      - run: deno task verify:runtime --out artifacts/e2e
      - run: sudo apt-get install -y fonts-noto-cjk
`,
    );
    const fixed = await checkCiCjkFonts(root);
    assertEquals(fixed, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("PR workflows must not run macOS jobs; push/tag-only macOS jobs are allowed", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-ci-macos-" });
  const dir = join(root, ".github", "workflows");
  await Deno.mkdir(dir, { recursive: true });
  try {
    await Deno.writeTextFile(
      join(dir, "blocked.yaml"),
      `name: Blocked
on: [push, pull_request]
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: deno test
`,
    );
    const blocked = await checkCiMacosPrIsolation(root);
    assertEquals(blocked.length, 1);
    assertEquals(blocked[0].ruleId, "CI-MACOS-PR-ISOLATION");
    assertEquals(blocked[0].severity, "error");
    assertEquals(blocked[0].line, 4);

    await Deno.writeTextFile(
      join(dir, "blocked.yaml"),
      `name: Split
on: [push, pull_request]
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: deno test
  macos:
    if: >-
      github.event_name == 'push' &&
      (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/'))
    strategy:
      matrix:
        os: [macos-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: deno test
  package:
    if: startsWith(github.ref, 'refs/tags/shell-v') || github.event_name == 'workflow_dispatch'
    runs-on: macos-15
    steps:
      - run: echo package
`,
    );
    assertEquals(await checkCiMacosPrIsolation(root), []);

    await Deno.writeTextFile(
      join(dir, "blocked.yaml"),
      `name: Release
on:
  push:
    tags: ["shell-v*"]
jobs:
  build:
    runs-on: macos-latest
    steps:
      - run: echo release
`,
    );
    assertEquals(await checkCiMacosPrIsolation(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("DETECT-GOLDEN-GUARD fails unguarded scripts and bypasses; allows eval scripts", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-golden-guard-test-" });
  const detect = join(root, "video-analyzer", "detect");
  const evalDir = join(root, "video-analyzer", "eval");
  await Deno.mkdir(join(detect, "s3hud"), { recursive: true });
  await Deno.mkdir(evalDir, { recursive: true });
  try {
    await Deno.writeTextFile(
      join(evalDir, "golden_clips.json"),
      JSON.stringify({
        clips: [{
          id: "m1",
          media: {
            local: ["recordings/clip.mkv"],
            lan: ["host/recordings/clip.mkv"],
          },
        }],
      }),
    );
    const writeValidSupport = async () => {
      await Deno.writeTextFile(
        join(detect, "golden_eval_blocklist.json"),
        JSON.stringify({
          clips: Array.from({ length: 13 }, (_, i) => ({
            id: i === 0 ? "m1" : `clip-${i}`,
            basenames: ["clip.mkv"],
            stems: ["clip"],
            paths: ["recordings/clip.mkv", "host/recordings/clip.mkv"],
            head_1mb_sha256: null,
          })),
        }),
      );
      await Deno.writeTextFile(
        join(detect, "golden_guard.py"),
        "def assert_not_golden(inputs, *, allow_eval_only=False):\n  # sha256\n  sys.exit(1)\n",
      );
      await Deno.writeTextFile(
        join(detect, "test_golden_guard.py"),
        "import unittest\n",
      );
      await Deno.writeTextFile(
        join(detect, "s3hud", "__init__.py"),
        "",
      );
      await Deno.writeTextFile(
        join(detect, "s3hud", "context.py"),
        "def predict():\n    return None\n",
      );
      await Deno.writeTextFile(
        join(detect, "export_context_small.py"),
        "def main():\n    pass\n",
      );
    };
    await writeValidSupport();

    await Deno.writeTextFile(
      join(detect, "train_rogue.py"),
      "from torch import nn\n\ndef main():\n    pass\n",
    );
    const unguarded = await checkDetectGoldenGuard(root);
    assertEquals(
      unguarded.filter((f) => f.ruleId === "DETECT-GOLDEN-GUARD").length,
      1,
    );
    assertEquals(unguarded[0].file, "video-analyzer/detect/train_rogue.py");

    await Deno.writeTextFile(
      join(detect, "train_rogue.py"),
      "from golden_guard import assert_not_golden\n\n" +
        "def main():\n" +
        "    # from golden_guard import assert_not_golden\n" +
        "    assert_not_golden([])\n" +
        "    assert_not_golden([], allow_eval_only=True)\n",
    );
    const bypass = await checkDetectGoldenGuard(root);
    assertEquals(bypass.length, 1);
    assertEquals(bypass[0].ruleId, "DETECT-GOLDEN-GUARD");
    assert(bypass[0].message.includes("allow_eval_only=True"));

    await Deno.writeTextFile(
      join(detect, "train_rogue.py"),
      "from golden_guard import assert_not_golden\n\n" +
        "def main():\n" +
        "    assert_not_golden([])\n",
    );
    assertEquals(await checkDetectGoldenGuard(root), []);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("CHANGELOG-USER-FACING blocks technical jargon in >= 0.11.3 and accepts player-facing notes", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-changelog-test-" });
  const guiDir = join(root, "gui");
  await Deno.mkdir(guiDir, { recursive: true });
  try {
    // Historical <= 0.11.2 entries are grandfathered; clean >= 0.11.3 passes.
    await Deno.writeTextFile(
      join(guiDir, "CHANGELOG.md"),
      `# s3si GUI

## 0.11.3

- 修复对局中击杀播报偶尔重复计数的问题，战绩统计更准确。
- 优化实时识别流畅度，降低激烈对战时的画面卡顿与丢帧。
- 修复对局结束最后一秒阵亡时偶发漏记死亡数的问题。

## 0.11.2

- Upgrade context_mnv3s_512.onnx Spatial-ROI with BattleClockEstimator and SHA-256.
`,
    );
    assertEquals(await checkGuiChangelogUserFacing(root), []);

    // Plain English player-facing bullets also pass.
    await Deno.writeTextFile(
      join(guiDir, "CHANGELOG.md"),
      `# s3si GUI

## 0.11.3

- Fixed duplicate kill counts when multiple splats appear in quick succession.
- Improved live match stability when overlays cover part of the map.
`,
    );
    assertEquals(await checkGuiChangelogUserFacing(root), []);

    // Technical jargon (filenames, symbols, ML terms, CLI flags, long essay) fails.
    await Deno.writeTextFile(
      join(guiDir, "CHANGELOG.md"),
      `# s3si GUI

## 0.11.3

- Upgrade \`context_mnv3s_512.onnx\` to Spatial-ROI with \`--no-team\` support.
- Fix \`raw.result.kill\` inside BattleClockEstimator for 13-clip golden A/B.
- ${"这是一段写给开发者看的超长实现细节说明".repeat(16)}
`,
    );
    const findings = await checkGuiChangelogUserFacing(root);
    assertEquals(findings.length >= 3, true);
    assertEquals(
      findings.every((f) => f.ruleId === "CHANGELOG-USER-FACING"),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
