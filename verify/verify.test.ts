import { assertEquals } from "../dev_deps.ts";
import { join } from "node:path";

function assert(cond: boolean, msg?: string): void {
  if (!cond) throw new Error(msg ?? "Assertion failed");
}
import {
  auditModelLoadingSource,
  auditReactEffects,
  buildBackendTranslator,
  checkArchitectureBoundaries,
  checkCiCjkFonts,
  checkCiMacosPrIsolation,
  checkFixedPartTempFiles,
  checkMyGoContractParity,
  forbidProductUseEffect,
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

Deno.test("auditReactEffects catches uncleaned timers/subscriptions and accepts cleaned ones", () => {
  const bad = `
    useEffect(() => {
      window.setTimeout(() => console.log("leak"), 100);
    }, []);
  `;
  const badFindings = auditReactEffects("gui/src/Leaky.tsx", bad);
  assertEquals(badFindings.length, 1);
  assertEquals(badFindings[0].ruleId, "ANTI-SLOP-REACT-EFFECT");

  const good = `
    useEffect(() => {
      const t = window.setTimeout(() => console.log("ok"), 100);
      return () => window.clearTimeout(t);
    }, []);
  `;
  assertEquals(auditReactEffects("gui/src/Clean.tsx", good).length, 0);
});

Deno.test("checkArchitectureBoundaries detects renderer -> node/backend boundary escapes", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-boundary-test-" });
  try {
    await Deno.mkdir(join(tmp, "gui", "src"), { recursive: true });
    await Deno.writeTextFile(
      join(tmp, "gui", "src", "Bad.tsx"),
      `import { readFile } from "node:fs/promises";\nexport const x = readFile;\n`,
    );
    const findings = await checkArchitectureBoundaries(tmp);
    assertEquals(findings.length, 1);
    assertEquals(findings[0].ruleId, "ARCH-BOUNDARY");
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

Deno.test("forbidProductUseEffect bans useEffect/useLayoutEffect outside gui/src/framework/", () => {
  const bad = `
    import { useEffect, useState } from "react";
    export function Demo() {
      useEffect(() => { console.log("hi"); }, []);
      return null;
    }
  `;
  const findings = forbidProductUseEffect("gui/src/App.tsx", bad);
  assert(findings.length >= 2);
  assertEquals(findings[0].ruleId, "NO-REACT-USE-EFFECT");

  const commentOnly =
    `// Never use useEffect() in product code\nexport const x = 1;\n`;
  assertEquals(
    forbidProductUseEffect("gui/src/App.tsx", commentOnly).length,
    0,
  );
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

Deno.test("checkMyGoContractParity matches Go slice generic events like []ProfileView", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "s3si-contract-test-" });
  try {
    await Deno.mkdir(join(tmp, "gui", "src"), { recursive: true });
    await Deno.writeTextFile(
      join(tmp, "gui", "core.go"),
      `package main\nvar ProfilesChanged = mygo.NewEvent[[]ProfileView]("profiles:changed")\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "gui", "service.go"),
      `package main\nfunc (s *Service) Profiles() []ProfileView { return nil }\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "gui", "src", "mygo.ts"),
      `export const S3SI = { profiles: bind<[], ProfileView[]>("S3SI.Profiles", () => []) };\nexport const events = { profilesChanged: event<ProfileView[]>("profiles:changed") };\n`,
    );
    const findings = await checkMyGoContractParity(tmp);
    assertEquals(findings.length, 0);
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
