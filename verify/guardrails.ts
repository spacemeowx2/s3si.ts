import { join, relative, resolve } from "node:path";
import type { CommandCheckResult, Finding, GuardrailReport } from "./types.ts";
import { checkLiveNextGuardrails } from "./live-next-lint.ts";
import { summarizeSupportCases } from "./report.ts";
import { runCmd } from "./worktree.ts";
import { auditEvalReport } from "../video-analyzer/eval/eval_report.ts";

// Live runtime sources plus the two HTML pages; no models or binaries.

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function sha256Hex(path: string): Promise<string> {
  const bytes = await Deno.readFile(path);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function walkFiles(
  dir: string,
  ignoreDirs = new Set(["node_modules", ".git", "dist", "build", ".accept"]),
): Promise<string[]> {
  const out: string[] = [];
  if (!(await exists(dir))) return out;
  for await (const entry of Deno.readDir(dir)) {
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      if (ignoreDirs.has(entry.name)) continue;
      out.push(...(await walkFiles(full, ignoreDirs)));
    } else if (entry.isFile) {
      out.push(full);
    }
  }
  return out.sort();
}

function tailText(text: string, maxLines = 40): string {
  const lines = text.trimEnd().split("\n");
  if (lines.length <= maxLines) return text.trim();
  return lines.slice(-maxLines).join("\n");
}

async function execCheck(
  id: string,
  name: string,
  cmd: string,
  args: string[],
  cwd: string,
): Promise<CommandCheckResult> {
  const start = performance.now();
  const res = await runCmd(cmd, args, cwd);
  const durationMs = Math.round(performance.now() - start);
  const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
  const status = res.ok ? "pass" : "fail";
  const summary = res.ok
    ? `${name} passed (${durationMs}ms)`
    : `${name} failed with exit code ${res.code}`;
  return {
    id,
    name,
    command: `${cmd} ${args.join(" ")}`,
    cwd,
    status,
    durationMs,
    exitCode: res.code,
    summary,
    outputTail: id === "support-cases"
      ? (res.ok
        ? summarizeSupportCases(res.stdout)
        : "Support register check failed. Run deno task verify:support locally.")
      : (res.ok ? undefined : tailText(combined, 45)),
  };
}

export async function runToolchainChecks(
  targetDir: string,
  _opts: { skipBuild?: boolean } = {},
): Promise<CommandCheckResult[]> {
  const results: CommandCheckResult[] = [];
  const root = resolve(targetDir);

  results.push(
    await execCheck("support-cases", "Support register validation", "deno", [
      "task",
      "verify:support",
    ], root),
  );
  results.push(
    await execCheck("deno-fmt", "Deno fmt check", "deno", [
      "fmt",
      "--check",
    ], root),
  );
  results.push(
    await execCheck("deno-lint", "Deno lint", "deno", ["lint"], root),
  );

  // Check core TypeScript entrypoints (matches .github/workflows/ci.yaml).
  const checkEntries = ["s3si.ts", "initRank.ts"];
  const scriptsDir = join(root, "scripts");
  if (await exists(scriptsDir)) {
    for await (const entry of Deno.readDir(scriptsDir)) {
      if (entry.isFile && entry.name.endsWith(".ts")) {
        checkEntries.push(`scripts/${entry.name}`);
      }
    }
  }
  results.push(
    await execCheck(
      "deno-check",
      "Deno typecheck entrypoints",
      "deno",
      ["check", ...checkEntries.sort()],
      root,
    ),
  );

  results.push(
    await execCheck("deno-test-core", "Deno core unit tests", "deno", [
      "test",
    ], root),
  );

  const analyzerDir = join(root, "video-analyzer");
  if (await exists(join(analyzerDir, "deno.json"))) {
    results.push(
      await execCheck(
        "deno-test-analyzer",
        "Video-analyzer live_next unit tests",
        "deno",
        ["task", "test"],
        analyzerDir,
      ),
    );
  }

  const guiDir = join(root, "gui");
  const guiPkgPath = join(guiDir, "package.json");
  if (await exists(guiPkgPath)) {
    const pkg = JSON.parse(await Deno.readTextFile(guiPkgPath)) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};

    if (!(await exists(join(guiDir, "node_modules")))) {
      results.push(
        await execCheck(
          "gui-npm-ci",
          "GUI npm ci",
          "npm",
          ["ci", "--no-audit", "--no-fund"],
          guiDir,
        ),
      );
    }

    if (scripts["bundle:s3si"]) {
      results.push(
        await execCheck(
          "gui-bundle-s3si",
          "GUI bundle s3si",
          "npm",
          ["run", "bundle:s3si"],
          guiDir,
        ),
      );
    }
    if (scripts["bundle:live"]) {
      results.push(
        await execCheck(
          "gui-bundle-live",
          "GUI bundle live scripts",
          "npm",
          ["run", "bundle:live"],
          guiDir,
        ),
      );
    }
    results.push(
      await execCheck(
        "gui-go-vet",
        "GUI Go vet",
        "go",
        ["vet", "./..."],
        guiDir,
      ),
    );
    results.push(
      await execCheck(
        "gui-go-test-race",
        "GUI Go tests (-race)",
        "go",
        ["test", "-race", "-v", "./..."],
        guiDir,
      ),
    );
    results.push(
      await execCheck(
        "gui-go-build",
        "GUI Go build",
        "go",
        ["build", "-o", Deno.build.os === "windows" ? "NUL" : "/dev/null", "."],
        guiDir,
      ),
    );
  }

  return results;
}

// ---------------------------------------------------------------------------
// Custom Deterministic Guardrails (Lauren Tan Inverted Pyramid Layer 2)
// Every diagnostic speaks directly to the agent: fix the root cause, never bypass.
// ---------------------------------------------------------------------------

export async function checkArchitectureBoundaries(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);
  const importRe =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

  const layers: Array<{
    dir: string;
    name: string;
    forbid: (spec: string, resolvedPosix: string) => string | null;
  }> = [
    {
      dir: join(root, "src"),
      name: "core-cli",
      forbid: (_spec, resolvedPosix) => {
        if (resolvedPosix.startsWith("gui/")) {
          return "Core CLI (src/) must not import desktop GUI code (gui/).";
        }
        if (resolvedPosix.startsWith("video-analyzer/")) {
          return "Core CLI (src/) must not import video-analyzer/ modules.";
        }
        return null;
      },
    },
    {
      dir: join(root, "video-analyzer", "live_next"),
      name: "live-analyzer",
      forbid: (_spec, resolvedPosix) => {
        if (resolvedPosix.startsWith("gui/")) {
          return "video-analyzer/live_next/ must stay decoupled from gui/.";
        }
        if (resolvedPosix.startsWith("src/")) {
          return "video-analyzer/live_next/ must not import s3si uploader src/.";
        }
        return null;
      },
    },
  ];

  for (const layer of layers) {
    const files = await walkFiles(layer.dir);
    for (const file of files) {
      if (!/\.(ts|tsx|js|jsx)$/.test(file)) continue;
      const content = await Deno.readTextFile(file);
      const relFile = relative(root, file).replaceAll("\\", "/");
      for (const match of content.matchAll(importRe)) {
        const spec = match[1] ?? match[2] ?? "";
        if (!spec) continue;
        const resolvedPosix = spec.startsWith(".")
          ? relative(root, resolve(file, "..", spec)).replaceAll("\\", "/")
          : spec;
        const reason = layer.forbid(spec, resolvedPosix);
        if (!reason) continue;
        const line = content.slice(0, match.index ?? 0).split("\n").length;
        findings.push({
          ruleId: "ARCH-BOUNDARY",
          severity: "error",
          file: relFile,
          line,
          message: `Layer boundary violation (${layer.name}): ${reason}`,
          why:
            "Cross-layer imports couple independent runtimes (CLI, video analyzer, browser WebView) and break bundling/packaging invariants.",
          fix:
            "Keep host logic behind the Go MyGo Service boundary or shared pure JSON contracts. Fix the dependency direction instead of bypassing the rule.",
        });
      }
    }
  }

  return findings;
}

/**
 * The main window is native Go UI now. These checks keep the web frontend
 * from creeping back: no React/Vite source tree, no generated RPC client, and
 * no web-only build settings in mygo.config.ts. The one web view left is the
 * overlay editor preview, which loads overlay.html and reports edits through
 * LiveLayoutBridge.
 */
export async function checkNativeUIArchitecture(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);
  const guiDir = join(root, "gui");
  if (!(await exists(guiDir))) return findings;

  const forbiddenPaths = [
    "src",
    "index.html",
    "vite.config.ts",
    "tsconfig.json",
  ];
  for (const name of forbiddenPaths) {
    const path = join(guiDir, name);
    if (await exists(path)) {
      findings.push({
        ruleId: "NATIVE-UI-NO-WEB-FRONTEND",
        severity: "error",
        file: `gui/${name}`,
        message: `Web frontend artifact gui/${name} still exists.`,
        why:
          "The main window is MyGo native UI written in Go. A React/Vite tree alongside it makes two renderers, two state models and two build paths that drift apart.",
        fix:
          "Delete the web frontend and port what it showed into gui/ui_*.go. Only overlay.html may load in a web view, for the OBS layout preview.",
      });
    }
  }

  const pkgPath = join(guiDir, "package.json");
  if (await exists(pkgPath)) {
    const pkg = JSON.parse(await Deno.readTextFile(pkgPath)) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const webDeps = [
      "react",
      "react-dom",
      "@types/react",
      "@types/react-dom",
      "vite",
      "@vitejs/plugin-react",
      "mygo-runtime",
      "@radix-ui/react-select",
      "@radix-ui/react-popover",
      "cmdk",
    ];
    for (const dep of webDeps) {
      if (pkg.dependencies?.[dep] || pkg.devDependencies?.[dep]) {
        findings.push({
          ruleId: "NATIVE-UI-NO-WEB-DEPS",
          severity: "error",
          file: "gui/package.json",
          message: `Web frontend dependency "${dep}" is still declared.`,
          why:
            "The native window has no page to mount: React, Radix, cmdk, Vite and the JS runtime are dead weight and invite a second UI.",
          fix:
            "Remove the dependency; package.json should only carry mygo-cli for packaging and mygo dev.",
        });
      }
    }
  }

  const configPath = join(guiDir, "mygo.config.ts");
  if (await exists(configPath)) {
    const cfg = await Deno.readTextFile(configPath);
    for (
      const token of [
        "devUrl",
        "devCommand",
        "buildCommand",
        "frontendDist",
        "bindings",
      ]
    ) {
      if (cfg.includes(token)) {
        findings.push({
          ruleId: "NATIVE-UI-NO-WEB-BUILD",
          severity: "error",
          file: "gui/mygo.config.ts",
          message:
            `mygo.config.ts still configures the web frontend ("${token}").`,
          why:
            "A native UI window needs no dev server, frontend build or generated TypeScript client; leaving these set makes `mygo dev` and `mygo build` expect a page.",
          fix:
            "Remove the web-only settings and keep `out`, resources, signing and updater configuration.",
        });
      }
    }
  }

  const corePath = join(guiDir, "core.go");
  if (await exists(corePath)) {
    const core = await Deno.readTextFile(corePath);
    if (!core.includes("Content:") || !core.includes("ui.View(")) {
      findings.push({
        ruleId: "NATIVE-UI-WINDOW",
        severity: "error",
        file: "gui/core.go",
        message: "The main window is not created with ui.View content.",
        why:
          "Without Content the window falls back to a web page, which no longer exists.",
        fix: "Create the window with Content: ui.View(c.ui.viewRoot).",
      });
    }
  }

  const mainPath = join(guiDir, "main.go");
  if (await exists(mainPath)) {
    const main = await Deno.readTextFile(mainPath);
    if (main.includes('BindAs("S3SI"')) {
      findings.push({
        ruleId: "NATIVE-UI-NO-RPC-CLIENT",
        severity: "error",
        file: "gui/main.go",
        message: "The removed S3SI web client is still bound.",
        why:
          "Native UI calls Service methods directly; a bound S3SI client has no caller and implies a page that does not exist.",
        fix:
          "Delete the bind; keep LiveLayoutBridge for the overlay preview only.",
      });
    }
  }

  for (const required of ["game-data.json", "history.go"]) {
    if (!(await exists(join(guiDir, required)))) {
      findings.push({
        ruleId: "NATIVE-UI-BATTLE-DATA",
        severity: "error",
        file: `gui/${required}`,
        message: `Native battle UI data is missing: gui/${required}.`,
        why:
          "The battles tab localizes SplatNet IDs from game-data.json and reads records through history.go. Without them the tab cannot render real battles.",
        fix:
          "Restore gui/history.go and run `cd gui && npm run generate:game-data` for gui/game-data.json.",
      });
    }
  }

  const testPath = join(guiDir, "ui_native_test.go");
  if (!(await exists(testPath))) {
    findings.push({
      ruleId: "NATIVE-UI-TESTS",
      severity: "error",
      file: "gui/ui_native_test.go",
      message: "Native UI view tests are missing.",
      why:
        "ui.Tester is the deterministic replacement for the old DOM/CDP checks: it renders the real views without a window.",
      fix:
        "Add ui_native_test.go with ui.NewTester tests for profiles, live, dialogs and status updates.",
    });
  }

  const guiFiles = await walkFiles(guiDir);
  if (guiFiles.some((file) => file.endsWith(".tsx"))) {
    findings.push({
      ruleId: "NATIVE-UI-NO-TSX",
      severity: "error",
      file: "gui/",
      message: "A .tsx file exists under gui/.",
      why: "JSX means a second, web renderer; the desktop shell is native Go.",
      fix: "Port the component to gui/ui_*.go and delete the .tsx file.",
    });
  }

  return findings;
}

export function isSafeLivePath(rel: string): boolean {
  const norm = rel.replaceAll("\\", "/");
  if (!norm || norm.startsWith("/") || norm.includes(":")) return false;
  for (const part of norm.split("/")) {
    if (part === "" || part === "." || part === "..") return false;
  }
  return true;
}

export async function checkLivePackagingInvariants(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);
  const buildLiveScript = join(root, "gui", "scripts", "build-live.ts");
  if (!(await exists(buildLiveScript))) return findings;

  // 1. Verify git does not track heavy/generated artifacts.
  const tracked = await runCmd("git", ["ls-files"], root);
  if (tracked.ok) {
    for (const raw of tracked.stdout.split("\n")) {
      const f = raw.trim();
      if (!f) continue;
      if (
        f.startsWith("gui/resources/live/") ||
        f.startsWith("gui/resources/bundle/") ||
        /\.onnx(\.data)?$/i.test(f) ||
        /ffmpeg.*\.(gz|exe)$/i.test(f)
      ) {
        findings.push({
          ruleId: "PACKAGING-TRACKED-ARTIFACT",
          severity: "error",
          file: f,
          message: `Generated or heavy binary asset is tracked in git: ${f}`,
          why:
            "Models, ffmpeg binaries, and generated live/s3si bundles must be built or downloaded on demand so the repo and installers stay lean.",
          fix:
            "Remove the file from git tracking (`git rm --cached`) and ensure .gitignore covers it.",
        });
      }
    }
  }

  // 2. Verify gui/mygo.config.ts safeguard exclusions.
  const mygoConfigPath = join(root, "gui", "mygo.config.ts");
  if (await exists(mygoConfigPath)) {
    const cfg = await Deno.readTextFile(mygoConfigPath);
    for (const token of [".onnx", "node_modules", "deno.lock", "ffmpeg"]) {
      if (!cfg.includes(token)) {
        findings.push({
          ruleId: "PACKAGING-MYGO-EXCLUDE",
          severity: "error",
          file: "gui/mygo.config.ts",
          message:
            `resourcesExclude in gui/mygo.config.ts does not guard against "${token}".`,
          why:
            "A local checkout with downloaded models or ffmpeg could leak tens of megabytes into desktop installers if mygo.config.ts lacks explicit exclusions.",
          fix:
            `Add an exclusion glob covering "${token}" to resourcesExclude in gui/mygo.config.ts.`,
        });
      }
    }
  }

  // 3. Inspect generated gui/resources/live/ bundle.
  const liveOutDir = join(root, "gui", "resources", "live");
  const manifestPath = join(liveOutDir, "manifest.json");
  if (!(await exists(manifestPath))) {
    findings.push({
      ruleId: "PACKAGING-LIVE-BUNDLE",
      severity: "error",
      file: "gui/resources/live/manifest.json",
      message: "gui/resources/live/manifest.json was not generated.",
      why:
        "The Go desktop shell requires manifest.json to extract and verify live runtime scripts.",
      fix:
        "Run `cd gui && npm run bundle:live` and ensure build-live.ts writes manifest.json.",
    });
    return findings;
  }

  const forbiddenRe =
    /(\.onnx(\.data)?$|(^|\/)node_modules(\/|$)|(^|\/)deno\.lock$|(^|\/)ffmpeg(\.exe)?$|\.test\.ts$|_check\.ts$|(^|\/)eval_lomo\.ts$|(^|\/)run_file\.ts$)/i;

  const actualFiles = await walkFiles(liveOutDir, new Set());
  for (const full of actualFiles) {
    const rel = relative(liveOutDir, full).replaceAll("\\", "/");
    if (forbiddenRe.test(rel)) {
      findings.push({
        ruleId: "PACKAGING-LIVE-BUNDLE",
        severity: "error",
        file: `gui/resources/live/${rel}`,
        message: `Forbidden artifact bundled in gui/resources/live/: ${rel}`,
        why:
          "Shipping ONNX models, node_modules, ffmpeg, lockfiles, or dev tests bloats installers for non-live users and breaks packaging guarantees.",
        fix:
          "Tighten the file filter in gui/scripts/build-live.ts so only runtime scripts and small JSON assets are copied.",
      });
    }
  }

  const manifest = JSON.parse(await Deno.readTextFile(manifestPath)) as {
    version?: string;
    files?: Record<string, string>;
  };
  if (!manifest.version || !manifest.files) {
    findings.push({
      ruleId: "PACKAGING-LIVE-MANIFEST",
      severity: "error",
      file: "gui/resources/live/manifest.json",
      message: "manifest.json is missing required version or files map.",
      why:
        "gui/live.go rejects manifests without a non-empty version and file checksum map.",
      fix:
        "Fix gui/scripts/build-live.ts to emit both version and files SHA-256 digests.",
    });
  } else {
    for (const [rel, expectedHash] of Object.entries(manifest.files)) {
      if (!isSafeLivePath(rel)) {
        findings.push({
          ruleId: "PACKAGING-LIVE-MANIFEST",
          severity: "error",
          file: "gui/resources/live/manifest.json",
          message: `Unsafe path in manifest.json: "${rel}"`,
          why:
            "safeLivePath() in gui/live.go rejects path traversal and absolute paths.",
          fix:
            "Normalize manifest paths to clean relative POSIX paths in build-live.ts.",
        });
        continue;
      }
      const diskPath = join(liveOutDir, ...rel.split("/"));
      if (!(await exists(diskPath))) {
        findings.push({
          ruleId: "PACKAGING-LIVE-MANIFEST",
          severity: "error",
          file: `gui/resources/live/${rel}`,
          message: `File listed in manifest.json is missing on disk: ${rel}`,
          why:
            "Go ensureScripts() will fail at runtime when extracting the live bundle.",
          fix:
            "Ensure build-live.ts writes every file referenced in manifest.json.",
        });
        continue;
      }
      const gotHash = await sha256Hex(diskPath);
      if (gotHash.toLowerCase() !== expectedHash.toLowerCase()) {
        findings.push({
          ruleId: "PACKAGING-LIVE-MANIFEST",
          severity: "error",
          file: `gui/resources/live/${rel}`,
          message: `SHA-256 mismatch for ${rel} in manifest.json`,
          why:
            "Corrupted or stale manifest hashes cause unnecessary re-writes or verification errors.",
          fix: "Re-run build-live.ts after all file writes complete.",
        });
      }
    }
  }

  // Verify models.json schema.
  const modelsJsonPath = join(liveOutDir, "models.json");
  if (await exists(modelsJsonPath)) {
    const models = JSON.parse(await Deno.readTextFile(modelsJsonPath)) as Array<
      {
        relPath?: string;
        asset?: string;
        bytes?: number;
        sha256?: string;
      }
    >;
    if (!Array.isArray(models) || models.length === 0) {
      findings.push({
        ruleId: "PACKAGING-MODELS-MANIFEST",
        severity: "error",
        file: "gui/resources/live/models.json",
        message: "models.json is empty or not an array.",
        why:
          "LiveManager needs MODEL_MANIFEST entries to compute download status and verify integrity.",
        fix:
          "Export MODEL_MANIFEST cleanly in video-analyzer/live_next/models.ts and serialize it in build-live.ts.",
      });
    } else {
      for (const item of models) {
        if (
          !item.relPath ||
          !item.asset ||
          typeof item.bytes !== "number" ||
          item.bytes <= 0 ||
          !/^[0-9a-f]{64}$/i.test(item.sha256 ?? "")
        ) {
          findings.push({
            ruleId: "PACKAGING-MODELS-MANIFEST",
            severity: "error",
            file: "gui/resources/live/models.json",
            message: `Invalid model manifest entry: ${JSON.stringify(item)}`,
            why:
              "Every on-demand model must pin exact byte length and 64-hex SHA-256.",
            fix: "Update MODEL_MANIFEST in video-analyzer/live_next/models.ts.",
          });
        }
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// i18n Parity & Backend Go String Coverage
// ---------------------------------------------------------------------------

export interface BackendTranslator {
  exact: Set<string>;
  rules: Array<{ key: string; regex: RegExp }>;
  matches(text: string): boolean;
}

export function buildBackendTranslator(
  zhDict: Record<string, string>,
): BackendTranslator {
  const prefixes = ["backend.", "setup.", "validation.", "log."];
  const exact = new Set<string>();
  const rules: Array<{ key: string; regex: RegExp }> = [];

  for (const [key, template] of Object.entries(zhDict)) {
    if (!prefixes.some((p) => key.startsWith(p))) continue;
    let pattern = "";
    let last = 0;
    let hasVar = false;
    for (const m of template.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
      hasVar = true;
      const idx = m.index ?? 0;
      pattern += template.slice(last, idx).replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&",
      );
      pattern += "(.+?)";
      last = idx + m[0].length;
    }
    pattern += template.slice(last).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!hasVar) {
      exact.add(template);
    } else {
      rules.push({ key, regex: new RegExp(`^${pattern}$`) });
    }
  }
  rules.sort((a, b) => b.regex.source.length - a.regex.source.length);

  return {
    exact,
    rules,
    matches(text: string): boolean {
      const trimmed = text.trim();
      if (!trimmed) return true;
      if (exact.has(trimmed)) return true;
      return rules.some((r) => r.regex.test(trimmed));
    },
  };
}

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{\{\s*(\w+)\s*\}\}/g))
    .map((m) => m[1])
    .sort();
}

export async function checkI18nInvariants(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);
  const i18nDir = join(root, "gui", "i18n");
  if (!(await exists(i18nDir))) return findings;

  const langs = ["zh-CN", "en", "ja"];
  const dicts: Record<string, Record<string, string>> = {};

  for (const lang of langs) {
    const filePath = join(i18nDir, `${lang}.json`);
    const rel = `gui/i18n/${lang}.json`;
    if (!(await exists(filePath))) {
      findings.push({
        ruleId: "I18N-PARITY",
        severity: "error",
        file: rel,
        message: `Missing i18n dictionary: ${rel}`,
        why:
          "All three supported locales (zh-CN, en, ja) must stay in lockstep.",
        fix: `Create ${rel} with every key from zh-CN.json.`,
      });
      continue;
    }
    const raw = await Deno.readFile(filePath);
    if (
      raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
    ) {
      findings.push({
        ruleId: "I18N-PARITY",
        severity: "error",
        file: rel,
        message: `${rel} contains a UTF-8 BOM.`,
        why: "UTF-8 BOM breaks strict JSON parsers and triggers Go i18n tests.",
        fix: "Re-save the JSON file as plain UTF-8 without BOM.",
      });
    }
    try {
      dicts[lang] = JSON.parse(new TextDecoder().decode(raw)) as Record<
        string,
        string
      >;
    } catch (err) {
      findings.push({
        ruleId: "I18N-PARITY",
        severity: "error",
        file: rel,
        message: `${rel} is invalid JSON: ${String(err)}`,
        why:
          "Invalid JSON breaks frontend compilation and runtime localization.",
        fix: "Fix the JSON syntax error in the dictionary.",
      });
    }
  }

  const base = dicts["zh-CN"];
  if (!base) return findings;

  for (const lang of langs) {
    const dict = dicts[lang];
    if (!dict) continue;
    const rel = `gui/i18n/${lang}.json`;
    for (const [key, val] of Object.entries(dict)) {
      if (lang !== "en" && val.includes("?")) {
        findings.push({
          ruleId: "I18N-MOJIBAKE",
          severity: "error",
          file: rel,
          message:
            `Key "${key}" contains ASCII '?' (possible mojibake): ${val}`,
          why:
            "Non-English dictionaries use full-width punctuation; ASCII '?' usually indicates broken encoding.",
          fix:
            "Replace corrupted text or use proper full-width punctuation ('？').",
        });
      }
      if (lang !== "zh-CN") {
        if (!(key in base)) {
          findings.push({
            ruleId: "I18N-PARITY",
            severity: "error",
            file: rel,
            message:
              `Extra key "${key}" in ${lang}.json not present in zh-CN.json.`,
            why: "Orphaned keys drift out of sync across languages.",
            fix: "Add the key to all locales or remove the unused key.",
          });
        }
      }
    }
    if (lang !== "zh-CN") {
      for (const [key, zhVal] of Object.entries(base)) {
        if (!(key in dict)) {
          findings.push({
            ruleId: "I18N-PARITY",
            severity: "error",
            file: rel,
            message: `Missing key "${key}" in ${lang}.json.`,
            why:
              "Missing keys silently fall back to Chinese/English in localized UIs.",
            fix: `Add "${key}" with matching placeholders to ${rel}.`,
          });
          continue;
        }
        const wantVars = extractPlaceholders(zhVal).join(",");
        const gotVars = extractPlaceholders(dict[key]).join(",");
        if (wantVars !== gotVars) {
          findings.push({
            ruleId: "I18N-PARITY",
            severity: "error",
            file: rel,
            message:
              `Placeholder mismatch for "${key}": expected [${wantVars}], got [${gotVars}].`,
            why:
              "Mismatched interpolation variables render literal {{var}} tokens to users.",
            fix: `Align placeholders in ${rel} for "${key}" with zh-CN.json.`,
          });
        }
      }
    }
  }

  // Backend Go message -> zh-CN.json tb() coverage check.
  const translator = buildBackendTranslator(base);
  const guiFiles = await walkFiles(join(root, "gui"));
  const goStringPatterns: Array<{ name: string; re: RegExp }> = [
    {
      name: "errors.New",
      re: /errors\.New\(\s*"([^"\\]*(?:\\.[^"\\]*)*)"\s*\)/g,
    },
    { name: "fmt.Errorf", re: /fmt\.Errorf\(\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g },
    { name: "message", re: /\.message\s*=\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g },
    {
      name: "resetToStopped",
      re: /\.resetToStopped\(\s*"([^"\\]*(?:\\.[^"\\]*)*)"\s*\)/g,
    },
    {
      name: "setState",
      re: /\.setState\(\s*[^,]+,\s*"([^"\\]*(?:\\.[^"\\]*)*)"\s*\)/g,
    },
    {
      name: "SupportedDetail",
      re: /\.SupportedDetail\s*=\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g,
    },
  ];
  const hasCjkRe = /[\u4e00-\u9fff]/;

  for (const file of guiFiles) {
    if (!file.endsWith(".go") || file.endsWith("_test.go")) continue;
    const text = await Deno.readTextFile(file);
    const rel = relative(root, file).replaceAll("\\", "/");
    for (const pat of goStringPatterns) {
      for (const m of text.matchAll(pat.re)) {
        const raw = m[1];
        if (!hasCjkRe.test(raw)) continue;
        // Substitute Go format verbs (%s, %d, %q, %w, %v) with sample text to test tb() regexes.
        const sample = raw
          .replaceAll(/%[#+\- 0-9.]*[svwdfq]/g, "SAMPLE")
          .replaceAll('\\"', '"');
        if (translator.matches(sample)) continue;
        const line = text.slice(0, m.index ?? 0).split("\n").length;
        findings.push({
          ruleId: "I18N-BACKEND-COVERAGE",
          severity: "warn",
          file: rel,
          line,
          message:
            `Go user-facing string (${pat.name}) has no matching backend.*/setup.*/log.* key in zh-CN.json: "${raw}"`,
          why:
            "gui/ui_i18n.go translates backend Go strings through the backend.* rules; unmatched strings leak untranslated Chinese into English and Japanese UIs.",
          fix:
            "Add a matching `backend.*` entry (with {{placeholders}} for format verbs) to zh-CN.json, en.json, and ja.json.",
        });
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Anti-Slop Rules (Lauren Tan: prevent escape hatches, uncleaned effects, bloat)
// ---------------------------------------------------------------------------

export async function checkAntiSlopRules(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);

  const scanDirs = [
    join(root, "src"),
    join(root, "video-analyzer", "live_next"),
    join(root, "gui", "scripts"),
  ];

  const tsIgnoreRe = /\/\/\s*@ts-(ignore|nocheck)\b/g;
  const bareDenoIgnoreRe = /\/\/\s*deno-lint-ignore\s*$/gm;

  for (const dir of scanDirs) {
    const files = await walkFiles(dir);
    for (const file of files) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      if (file.endsWith("mygo.ts")) continue; // generated
      const text = await Deno.readTextFile(file);
      const rel = relative(root, file).replaceAll("\\", "/");

      for (const m of text.matchAll(tsIgnoreRe)) {
        const line = text.slice(0, m.index ?? 0).split("\n").length;
        findings.push({
          ruleId: "ANTI-SLOP-SUPPRESSION",
          severity: "error",
          file: rel,
          line,
          message: `Forbidden TypeScript suppression "${m[0].trim()}".`,
          why:
            "Suppressing the type checker hides real contract bugs and teaches future agents to bypass compiler checks.",
          fix: "Fix the underlying type error instead of suppressing it.",
        });
      }

      for (const m of text.matchAll(bareDenoIgnoreRe)) {
        const line = text.slice(0, m.index ?? 0).split("\n").length;
        findings.push({
          ruleId: "ANTI-SLOP-SUPPRESSION",
          severity: "error",
          file: rel,
          line,
          message: "Bare `// deno-lint-ignore` without specifying a rule ID.",
          why: "Blanket lint ignores silence unrelated bugs added later.",
          fix:
            "Fix the lint issue at the root cause, or name the exact rule if strictly unavoidable.",
        });
      }
    }
  }

  // Flag static `.part` temporary download paths that can collide under concurrent restarts.
  findings.push(...(await checkFixedPartTempFiles(root)));

  return findings;
}

export async function checkFixedPartTempFiles(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);
  const candidates = [
    join(root, "video-analyzer", "live_next", "models.ts"),
    join(root, "gui", "ffmpeg.go"),
  ];
  const fixedPartRe =
    /(?:\+?\s*["'`]\.(?:gz\.)?part["'`]|\$\{[^}]+\}\.part[`'"])/g;
  const uniqueTokenRe =
    /\b(?:randomUUID|CreateTemp|MkdirTemp|os\.Getpid|Deno\.pid|Date\.now|UnixNano|rand\.)\b/;

  for (const file of candidates) {
    if (!(await exists(file))) continue;
    const text = await Deno.readTextFile(file);
    const rel = relative(root, file).replaceAll("\\", "/");
    for (const m of text.matchAll(fixedPartRe)) {
      const idx = m.index ?? 0;
      const lineStart = text.lastIndexOf("\n", idx) + 1;
      const lineEnd = text.indexOf("\n", idx);
      const fullLine = text.slice(
        lineStart,
        lineEnd === -1 ? text.length : lineEnd,
      );
      if (uniqueTokenRe.test(fullLine)) continue;
      const line = text.slice(0, idx).split("\n").length;
      findings.push({
        ruleId: "ANTI-SLOP-FIXED-PART-FILE",
        severity: "error",
        file: rel,
        line,
        message: `Fixed temporary download path "${
          m[0].trim()
        }" can collide across rapid Stop -> Start retries.`,
        why:
          "If a canceled download overlaps briefly with a restarted download, both writers corrupt the same .part file before atomic rename.",
        fix:
          "Include a unique suffix (e.g., crypto.randomUUID() in TS or os.CreateTemp / time.Now().UnixNano() in Go) in temporary download paths and clean it up in finally/defer.",
      });
    }
  }
  return findings;
}

export function auditReactEffects(relFile: string, source: string): Finding[] {
  const findings: Finding[] = [];
  const effectRe = /use(?:Layout)?Effect\(\s*\(\s*\)\s*=>\s*\{/g;

  for (const m of source.matchAll(effectRe)) {
    const startIdx = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let i = startIdx;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      i++;
    }
    const body = source.slice(startIdx, Math.max(startIdx, i - 1));
    const hasImperativeSub =
      /\b(?:setTimeout|setInterval|requestAnimationFrame|addEventListener)\s*\(/
        .test(
          body,
        ) || /\bevents\.[a-zA-Z0-9_]+\.on\s*\(/.test(body);

    if (!hasImperativeSub) continue;

    // A cleanup return in the effect body (e.g. `return () => ...` or `return events.foo.on(...)`).
    const hasCleanup = /\breturn\s+(?:\(\s*\)\s*=>|function\b|\w+\s*\()/.test(
      body,
    );
    if (!hasCleanup) {
      const line = source.slice(0, m.index ?? 0).split("\n").length;
      findings.push({
        ruleId: "ANTI-SLOP-REACT-EFFECT",
        severity: "error",
        file: relFile,
        line,
        message:
          "useEffect registers a timer, event listener, or MyGo event subscription without returning a cleanup function.",
        why:
          "Uncleaned timers and listeners leak across mounts/view switches, causing duplicate callbacks, stale state updates, and CPU/GC spikes.",
        fix:
          "Return a cleanup function (`return () => { ... }`) that clears timers and unsubscribes listeners.",
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Visual-model evaluation contract (Trust Pyramid layer 3)
// ---------------------------------------------------------------------------

const EVAL_FIXTURES = "video-analyzer/eval/fixtures/train_audit";

const EVAL_GATE_FILES = [
  "video-analyzer/eval/truth_schema.ts",
  "video-analyzer/eval/truth_schema.test.ts",
  "video-analyzer/eval/eval_report.ts",
  "video-analyzer/eval/eval_report.test.ts",
  `${EVAL_FIXTURES}/report_complete.json`,
  `${EVAL_FIXTURES}/report_incomplete.json`,
];

/**
 * Learning/eval contracts are code, not a checklist in a doc.
 *
 * This rule proves on every `verify:static` run that:
 *   - the truth boundary and report contract still exist,
 *   - they are wired into `deno task check` / `verify:self`,
 *   - an incomplete visual-eval report is rejected.
 *
 * Removing or weakening a contract therefore turns the static check red instead
 * of silently letting an unauditable report publish a green metric.
 */
export async function checkEvalGateContract(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const findings: Finding[] = [];

  for (const rel of EVAL_GATE_FILES) {
    if (await exists(join(root, rel))) continue;
    findings.push({
      ruleId: "EVAL-GATE-MISSING",
      severity: "error",
      file: rel,
      message: `Evaluation gate file is missing: ${rel}`,
      why:
        "Without the leakage gate, truth boundary and report contract, a visual model can train on its own evaluation recordings and still publish a green metric.",
      fix:
        "Restore the file from main, or update EVAL_GATE_FILES together with a replacement gate.",
    });
  }
  if (findings.length > 0) return findings;

  const denoPath = join(root, "deno.json");
  if (await exists(denoPath)) {
    try {
      const pkg = JSON.parse(await Deno.readTextFile(denoPath)) as {
        tasks?: Record<string, string>;
      };
      const tasks = pkg.tasks ?? {};
      const wiring: Array<[string, string, string]> = [
        [
          "check",
          "video-analyzer/eval/truth_schema.ts",
          "`deno task check` must typecheck the truth boundary",
        ],
        [
          "check",
          "video-analyzer/eval/eval_report.ts",
          "`deno task check` must typecheck the report contract",
        ],
        [
          "verify:self",
          "video-analyzer/eval/",
          "`deno task verify:self` must run the eval gate unit tests",
        ],
      ];
      for (const [task, needle, message] of wiring) {
        if ((tasks[task] ?? "").includes(needle)) continue;
        findings.push({
          ruleId: "EVAL-GATE-WIRING",
          severity: "error",
          file: "deno.json",
          message: `Task "${task}" does not invoke ${needle}: ${message}.`,
          why:
            "A gate that no task runs is documentation; stale tasks let leakage reach training unnoticed.",
          fix: `Add ${needle} to the "${task}" task in deno.json.`,
        });
      }
    } catch (error) {
      findings.push({
        ruleId: "EVAL-GATE-WIRING",
        severity: "error",
        file: "deno.json",
        message: `deno.json is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
        why: "The task wiring cannot be verified.",
        fix: "Fix the JSON syntax error in deno.json.",
      });
    }
  }

  const readFixture = async (name: string): Promise<unknown> =>
    JSON.parse(await Deno.readTextFile(join(root, EVAL_FIXTURES, name)));

  try {
    const incomplete = await auditEvalReport(
      await readFixture("report_incomplete.json"),
      { checkFiles: false },
    );
    const codes = incomplete.issues.map((issue) => issue.code);
    if (
      incomplete.admissible ||
      !codes.includes("metrics.jitter.missing") ||
      !codes.includes("frame_samples.missed_enemy_death_window.missing")
    ) {
      findings.push({
        ruleId: "EVAL-GATE-BEHAVIOR",
        severity: "error",
        file: `${EVAL_FIXTURES}/report_incomplete.json`,
        message:
          "An incomplete visual-eval report is no longer rejected for missing jitter/miss gallery.",
        why:
          "A pass claim without jitter or missed-frame evidence cannot be independently reviewed.",
        fix: "Restore the completeness checks in eval_report.ts.",
      });
    }

    const complete = await auditEvalReport(
      await readFixture("report_complete.json"),
      { checkFiles: false },
    );
    if (!complete.admissible) {
      findings.push({
        ruleId: "EVAL-GATE-BEHAVIOR",
        severity: "error",
        file: `${EVAL_FIXTURES}/report_complete.json`,
        message: `Complete visual-eval report is rejected: ${
          complete.issues.map((issue) => issue.code).join(", ")
        }`,
        why:
          "Over-strict checks would make the contract impossible to satisfy.",
        fix: "Align eval_report.ts with the documented report schema.",
      });
    }
  } catch (error) {
    findings.push({
      ruleId: "EVAL-GATE-BEHAVIOR",
      severity: "error",
      file: EVAL_FIXTURES,
      message: `Evaluation gate fixtures could not be audited: ${
        error instanceof Error ? error.message : String(error)
      }`,
      why:
        "Static verification cannot prove leakage blocking or report completeness without runnable fixtures.",
      fix: "Fix the fixture JSON or the gate module import.",
    });
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Model artifact admission guardrail
// ---------------------------------------------------------------------------

/**
 * Legacy ONNX loaders that predate the manifest contract.  New code must not
 * be added here: it has to resolve its model through
 * `loadVerifiedModelManifest()` so the hash / leakage / finite-smoke checks are
 * enforced before any bytes reach `InferenceSession.create`.
 */
export const LEGACY_ONNX_LOADERS = new Set([
  "video-analyzer/live_next/context.ts",
  "video-analyzer/live_next/layout.ts",
  "video-analyzer/live_next/map-reader.ts",
  "video-analyzer/live_next/ocr.ts",
  "video-analyzer/live_next/roster.ts",
]);

const ONNX_SESSION_RE =
  /\bInferenceSession\s*\.\s*(?:create|createSession)\s*\(/;
const VERIFIED_LOADER_RE = /\bloadVerifiedModelManifest\s*\(/;

/** Pure rule so the guardrail itself is unit tested. */
export function auditModelLoadingSource(
  relFile: string,
  source: string,
): Finding[] {
  if (relFile.endsWith("model_manifest.ts")) return [];
  if (LEGACY_ONNX_LOADERS.has(relFile)) return [];
  if (!ONNX_SESSION_RE.test(source)) return [];
  if (VERIFIED_LOADER_RE.test(source)) return [];
  const index = source.search(ONNX_SESSION_RE);
  return [{
    ruleId: "MODEL-MANIFEST-BYPASS",
    severity: "error",
    file: relFile,
    line: source.slice(0, index).split("\n").length,
    message:
      "ONNX session is created without `loadVerifiedModelManifest()`; a raw `.onnx` load bypasses the model admission contract.",
    why:
      "A bare ONNX file has no pinned SHA-256, no declared input geometry and no zero-leakage / finite-smoke proof. Loading it directly is how a stale NaN export silently ships and reports `A = 0`.",
    fix:
      "Resolve the model through `loadVerifiedModelManifest()` (strict mode) and read the input/output contract from the returned manifest. The dev/test escape hatch is a parameter of that loader, not a raw session.",
  }];
}

export async function checkVerifiedModelLoading(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const dir = join(root, "video-analyzer", "live_next");
  const findings: Finding[] = [];
  for (const file of await walkFiles(dir)) {
    if (!/\.ts$/.test(file) || file.endsWith(".test.ts")) continue;
    const rel = relative(root, file).replaceAll("\\", "/");
    const source = await Deno.readTextFile(file);
    findings.push(...auditModelLoadingSource(rel, source));
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Hard-coded pixel anchor guardrail
// ---------------------------------------------------------------------------

/**
 * Measured 1920x1080 anchor constants that predate this rule and are frozen.
 *
 * These are *legacy* names, not values: renaming one or adding a new one must
 * go through `layout.ts` / a frame-derived expression instead.  Both the
 * top-HUD strip and the feed detector were calibrated against real recordings,
 * so their anchors cannot be deleted without a visual regression, but nothing
 * new may join this list.
 */
export const LEGACY_PIXEL_ANCHORS: Record<string, readonly string[]> = {
  "video-analyzer/live_next/camera.ts": [
    "TOP_STRIP_X",
    "TOP_TILE_CENTRES",
    "RULE_X",
    "RULE_Y",
  ],
  "video-analyzer/live_next/feed_cards.ts": [
    "ICON_RIGHT",
    "FEED_CARD_PITCH",
  ],
  "video-analyzer/live_next/layout.ts": [
    "NOMINAL_ICON_Y",
    "HUD_BAND_BOTTOM",
  ],
  "video-analyzer/live_next/map-reader.ts": ["ROW_X", "ROW_Y"],
  // The overlay offset clamp is the nominal 1920x1080 envelope, not a
  // detection anchor: it intentionally refers to the reference resolution.
  "video-analyzer/live_next/overlay-layout.ts": [
    "OVERLAY_OFFSET_LIMIT_X",
    "OVERLAY_OFFSET_LIMIT_Y",
  ],
  "video-analyzer/live_next/roster.ts": ["BOX_X", "CENTRES"],
};

/** The smallest literal that is a screen position rather than padding. */
const MIN_PIXEL_ANCHOR = 24;

/**
 * A constant whose *last* name segment names a screen coordinate.  `TOP_W`
 * (a size) and `LEFT_EDGE` (a threshold) are deliberately not anchors; sizes
 * scale with the frame and thresholds describe noise, not a position.
 */
const PIXEL_ANCHOR_SUFFIX =
  /(?:^|_)(?:X|Y|X0|X1|X2|Y0|Y1|Y2|XC|YC|LEFT|RIGHT|TOP|BOTTOM|CENTRE|CENTRES|CENTER|CENTERS|ANCHOR|POS|BASE|PITCH)$/;
const PIXEL_ANCHOR_EXEMPT = /^(?:REF_[WH]|.*_(?:RATIO|FRACTION|PCT|PERCENT))$/;

const CONST_DECL =
  /^\s*(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*(?::[^=\n]+)?=\s*([^;\n]+?)\s*;?\s*$/;

function stripTsComments(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, (m) => m.replaceAll(/[^\n]/g, " "))
    .replaceAll(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

/** Bare integer/float literals, or a flat array of them. */
function literalPixels(rhs: string): number[] | null {
  const expr = rhs.replace(/\s+as\s+const$/, "").trim();
  if (/^-?(?:\d+(?:\.\d+)?|0x[0-9a-fA-F]+)$/.test(expr)) {
    return [Number(expr)];
  }
  if (/^\[[\s\d.,+-]+\]$/.test(expr)) {
    const numbers = expr.match(/-?\d+(?:\.\d+)?/g);
    return numbers ? numbers.map(Number) : null;
  }
  return null;
}

/**
 * Reject a detection/tracking constant that pins a screen position to a bare
 * 1920x1080 pixel literal.
 *
 * `--auto-layout` only shifts crop windows; a constant like
 * `CARD_BASE_YC = 225` stays at the nominal origin and silently compares rows
 * from the wrong place, which shows up as duplicate or missed kills.
 */
export function auditPixelAnchorSource(
  relFile: string,
  source: string,
): Finding[] {
  if (relFile.endsWith(".test.ts") || relFile.includes("/fixtures/")) return [];
  const legacy = new Set(LEGACY_PIXEL_ANCHORS[relFile] ?? []);
  const findings: Finding[] = [];
  const lines = stripTsComments(source).split("\n");
  lines.forEach((line, index) => {
    const match = CONST_DECL.exec(line);
    if (!match) return;
    const [, name, rhs] = match;
    if (!PIXEL_ANCHOR_SUFFIX.test(name)) return;
    if (PIXEL_ANCHOR_EXEMPT.test(name)) return;
    if (legacy.has(name)) return;
    const pixels = literalPixels(rhs);
    if (!pixels) return;
    if (!pixels.some((value) => Math.abs(value) >= MIN_PIXEL_ANCHOR)) return;
    findings.push({
      ruleId: "LIVE-PIXEL-ANCHOR",
      severity: "error",
      file: relFile,
      line: index + 1,
      message: `Hard-coded pixel anchor ${name} = ${rhs}.`,
      why:
        "A global 1920x1080 position does not follow `--auto-layout` or a scaled/letterboxed HUD, so row matching compares the wrong y and duplicates or drops kills.",
      fix:
        "Derive the anchor from the live frame (`frame.height * ratio`, `feed.height`), from `FEED_CARD_PITCH`, or from `layout.ts`. If it is an unavoidable measured anchor, route it through `layout.ts` instead of a bare literal.",
    });
  });
  return findings;
}

export async function checkLivePixelAnchors(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const dir = join(root, "video-analyzer", "live_next");
  const findings: Finding[] = [];
  for (const file of await walkFiles(dir)) {
    if (!/\.ts$/.test(file) || file.endsWith(".test.ts")) continue;
    const rel = relative(root, file).replaceAll("\\", "/");
    findings.push(
      ...auditPixelAnchorSource(rel, await Deno.readTextFile(file)),
    );
  }
  return findings;
}

/**
 * Every training, fine-tuning, sampling and negative-mining script under
 * `video-analyzer/detect/` must import and call `golden_guard.assert_not_golden`
 * before touching dataset inputs. Read-only eval/inference modules are listed
 * explicitly; adding a new script is denied by default until it is guarded or
 * consciously added here, so a future training script cannot bypass the gate.
 */
const DETECT_GOLDEN_GUARD_EXEMPT = new Map<string, string>([
  [
    "video-analyzer/detect/export_context_small.py",
    "read-only eval/export script (no training or sampling data input)",
  ],
  ["video-analyzer/detect/s3hud/__init__.py", "package marker"],
  [
    "video-analyzer/detect/s3hud/context.py",
    "inference-time context classifier module",
  ],
]);

function stripPythonCommentsAndDocstrings(source: string): string {
  // Remove triple-quoted docstrings first so a prose mention cannot satisfy
  // the import/call check, then strip inline `#` comments line by line.
  const withoutDocstrings = source
    .replaceAll(/"""[\s\S]*?"""/g, "")
    .replaceAll(/'''[\s\S]*?'''/g, "");
  return withoutDocstrings.split("\n").map((line) => {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
    }
    return line;
  }).join("\n");
}

interface GoldenManifestClip {
  id: string;
  media?: { local?: string[]; lan?: string[] };
  truth?: string | null;
}

export async function checkDetectGoldenGuard(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);
  const detectDir = join(root, "video-analyzer", "detect");
  if (!(await exists(detectDir))) return findings;

  const blocklistRel = "video-analyzer/detect/golden_eval_blocklist.json";
  const guardRel = "video-analyzer/detect/golden_guard.py";
  const testRel = "video-analyzer/detect/test_golden_guard.py";
  const blocklistPath = join(root, blocklistRel);

  let blocklist: {
    clips?: Array<{
      id?: string;
      basenames?: string[];
      stems?: string[];
      paths?: string[];
      head_1mb_sha256?: string | null;
    }>;
  } | null = null;

  if (!(await exists(blocklistPath))) {
    findings.push({
      ruleId: "DETECT-GOLDEN-GUARD",
      severity: "error",
      file: blocklistRel,
      message: "Golden evaluation blocklist is missing.",
      why:
        "Training/sampling scripts need a read-only inventory of the 13-clip golden eval set to match clip IDs, basenames/stems, paths and content hashes.",
      fix:
        "Restore video-analyzer/detect/golden_eval_blocklist.json from video-analyzer/eval/golden_clips.json.",
    });
  } else {
    try {
      blocklist = JSON.parse(await Deno.readTextFile(blocklistPath));
    } catch (error) {
      findings.push({
        ruleId: "DETECT-GOLDEN-GUARD",
        severity: "error",
        file: blocklistRel,
        message: `Golden evaluation blocklist is not valid JSON: ${error}`,
        why:
          "golden_guard.py loads this manifest at runtime; malformed JSON disables the zero-leakage gate.",
        fix:
          "Fix the JSON syntax and keep it in sync with video-analyzer/eval/golden_clips.json.",
      });
    }
  }

  if (blocklist) {
    const clips = blocklist.clips ?? [];
    const evalManifestRel = "video-analyzer/eval/golden_clips.json";
    const evalManifestPath = join(root, evalManifestRel);
    if (clips.length !== 13) {
      findings.push({
        ruleId: "DETECT-GOLDEN-GUARD",
        severity: "error",
        file: blocklistRel,
        message:
          `Golden evaluation blocklist has ${clips.length} clips instead of 13.`,
        why:
          "The L1/L2 contract freezes all 13 golden clips; a partial blocklist lets a held-out golden recording leak into training.",
        fix:
          "Regenerate the blocklist from video-analyzer/eval/golden_clips.json so all 13 clips are present.",
      });
    }
    if (await exists(evalManifestPath)) {
      try {
        const manifest = JSON.parse(
          await Deno.readTextFile(evalManifestPath),
        ) as { clips?: GoldenManifestClip[] };
        const byId = new Map(
          clips.map((clip) => [clip.id ?? "", clip] as const),
        );
        for (const sourceClip of manifest.clips ?? []) {
          const blocked = byId.get(sourceClip.id);
          if (!blocked) {
            findings.push({
              ruleId: "DETECT-GOLDEN-GUARD",
              severity: "error",
              file: blocklistRel,
              message:
                `Golden blocklist is missing clip id "${sourceClip.id}" from ${evalManifestRel}.`,
              why:
                "Drift between the golden manifest and the training blocklist would silently allow a golden clip into training.",
              fix:
                `Add the "${sourceClip.id}" clip metadata (basenames, stems, paths) to golden_eval_blocklist.json.`,
            });
            continue;
          }
          const expectedPaths = [
            ...(sourceClip.media?.local ?? []),
            ...(sourceClip.media?.lan ?? []),
          ];
          for (const path of expectedPaths) {
            const basename = path.replaceAll("\\", "/").split("/").pop() ?? "";
            const dot = basename.lastIndexOf(".");
            const stem = dot > 0 ? basename.slice(0, dot) : basename;
            if (!(blocked.paths ?? []).includes(path)) {
              findings.push({
                ruleId: "DETECT-GOLDEN-GUARD",
                severity: "error",
                file: blocklistRel,
                message:
                  `Golden blocklist clip "${sourceClip.id}" is missing path "${path}".`,
                why:
                  "Known local/LAN golden paths must stay in the read-only inventory so path-based matching cannot regress.",
                fix:
                  "Copy the path from video-analyzer/eval/golden_clips.json into golden_eval_blocklist.json.",
              });
            }
            if (!(blocked.basenames ?? []).includes(basename)) {
              findings.push({
                ruleId: "DETECT-GOLDEN-GUARD",
                severity: "error",
                file: blocklistRel,
                message:
                  `Golden blocklist clip "${sourceClip.id}" is missing basename "${basename}".`,
                why:
                  "Basename matching is the primary defense against renamed/copied golden media folders.",
                fix:
                  "Add the basename to clip.basenames in golden_eval_blocklist.json.",
              });
            }
            if (!(blocked.stems ?? []).includes(stem)) {
              findings.push({
                ruleId: "DETECT-GOLDEN-GUARD",
                severity: "error",
                file: blocklistRel,
                message:
                  `Golden blocklist clip "${sourceClip.id}" is missing stem "${stem}".`,
                why:
                  "Stem matching catches extracted-frame naming such as `<golden-stem>_0001.png`.",
                fix:
                  "Add the stem to clip.stems in golden_eval_blocklist.json.",
              });
            }
          }
        }
      } catch (error) {
        findings.push({
          ruleId: "DETECT-GOLDEN-GUARD",
          severity: "error",
          file: evalManifestRel,
          message: `Golden manifest is not valid JSON: ${error}`,
          why:
            "The static gate cannot prove blocklist parity against an unreadable golden manifest.",
          fix: "Fix video-analyzer/eval/golden_clips.json.",
        });
      }
    }
  }

  const guardPath = join(root, guardRel);
  if (!(await exists(guardPath))) {
    findings.push({
      ruleId: "DETECT-GOLDEN-GUARD",
      severity: "error",
      file: guardRel,
      message: "Golden guard module golden_guard.py is missing.",
      why:
        "Training and sampling scripts import assert_not_golden from this module; without it the hard L1 fuse does not exist.",
      fix:
        "Restore video-analyzer/detect/golden_guard.py with assert_not_golden(inputs, *, allow_eval_only=False).",
    });
  } else {
    const guard = await Deno.readTextFile(guardPath);
    for (
      const [token, detail] of [
        ["def assert_not_golden(", "assert_not_golden entrypoint"],
        ["allow_eval_only", "allow_eval_only keyword"],
        ["sys.exit(1)", "sys.exit(1) hard fuse"],
        ["sha256", "first-1MB SHA-256 content matching"],
      ] as const
    ) {
      if (!guard.includes(token)) {
        findings.push({
          ruleId: "DETECT-GOLDEN-GUARD",
          severity: "error",
          file: guardRel,
          message: `golden_guard.py is missing the ${detail}.`,
          why:
            "The golden-set zero-leakage contract requires clip-ID, basename/stem, optional hash blocking and an explicit exit(1) fuse.",
          fix:
            `Restore the ${detail} in golden_guard.py instead of weakening the guard.`,
        });
      }
    }
  }

  if (!(await exists(join(root, testRel)))) {
    findings.push({
      ruleId: "DETECT-GOLDEN-GUARD",
      severity: "error",
      file: testRel,
      message: "Golden guard unit tests are missing.",
      why:
        "Positive and negative tests prove normal training samples pass while golden basenames, IDs and hashes fuse.",
      fix:
        "Restore video-analyzer/detect/test_golden_guard.py and run it with python3 -m unittest.",
    });
  }

  const detectFiles = await walkFiles(detectDir);
  for (const file of detectFiles) {
    if (!file.endsWith(".py")) continue;
    const rel = relative(root, file).replaceAll("\\", "/");
    if (rel === guardRel || rel === testRel) continue;
    const relInDetect = rel.slice("video-analyzer/detect/".length);
    if (/^(?:test_[^/]*|.*_test)\.py$/.test(relInDetect)) continue;
    const exemptReason = DETECT_GOLDEN_GUARD_EXEMPT.get(rel);
    if (exemptReason) continue;

    const source = stripPythonCommentsAndDocstrings(
      await Deno.readTextFile(file),
    );
    const importsGuard =
      /^\s*(?:from\s+golden_guard\s+import\s+[^\n]*\bassert_not_golden\b|import\s+golden_guard\b)/m
        .test(source);
    const callsGuard = /(?<![\w.])(?:golden_guard\.)?assert_not_golden\s*\(/
      .test(source);
    if (!importsGuard || !callsGuard) {
      findings.push({
        ruleId: "DETECT-GOLDEN-GUARD",
        severity: "error",
        file: rel,
        message:
          `${relInDetect} does not import and call golden_guard.assert_not_golden().`,
        why:
          "Every training, fine-tuning, sampling and negative-mining entrypoint under video-analyzer/detect/ must fuse if its input hits the 13-clip golden evaluation set (clip ID, basename/stem, path or first-1MB hash).",
        fix:
          "Add `from golden_guard import assert_not_golden` and call `assert_not_golden(...)` on every dataset input before reading frames/metadata. Read-only eval scripts belong in DETECT_GOLDEN_GUARD_EXEMPT with a reason.",
      });
    }
    if (/allow_eval_only\s*=\s*True/.test(source)) {
      findings.push({
        ruleId: "DETECT-GOLDEN-GUARD",
        severity: "error",
        file: rel,
        message:
          `${relInDetect} bypasses the golden guard with allow_eval_only=True.`,
        why:
          "Only explicit read-only eval scripts may pass allow_eval_only=True; training/sampling scripts must never disable the zero-leakage fuse.",
        fix:
          "Remove allow_eval_only=True from training/sampling callers and filter golden inputs out of the dataset instead.",
      });
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// GUI Go guardrails (Windows WebView2 sync eval + atomic user-data writes)
// ---------------------------------------------------------------------------

/** Blank Go comments and string literals while preserving newlines/columns. */
function stripGoCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === '"') {
      out += " ";
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        const c = source[i];
        out += c === "\n" ? "\n" : " ";
        i++;
        if (c === '"') break;
      }
      continue;
    }
    if (ch === "`") {
      out += " ";
      i++;
      while (i < source.length) {
        const c = source[i];
        out += c === "\n" ? "\n" : " ";
        i++;
        if (c === "`") break;
      }
      continue;
    }
    if (ch === "'") {
      out += " ";
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        const c = source[i];
        out += c === "\n" ? "\n" : " ";
        i++;
        if (c === "'") break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

interface GoBlockRange {
  name: string;
  start: number;
  end: number;
}

function matchingBraceEnd(source: string, openBrace: number): number {
  let depth = 0;
  for (let i = openBrace; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

function goFuncRanges(source: string): GoBlockRange[] {
  const ranges: GoBlockRange[] = [];
  const re = /^func\s+(?:\([^)\n]*\)\s*)?([A-Za-z_]\w*)\s*\(/gm;
  for (const m of source.matchAll(re)) {
    const openBrace = source.indexOf("{", (m.index ?? 0) + m[0].length);
    if (openBrace < 0) continue;
    ranges.push({
      name: m[1],
      start: m.index ?? 0,
      end: matchingBraceEnd(source, openBrace),
    });
  }
  return ranges;
}

function goRoutineRanges(source: string): GoBlockRange[] {
  const ranges: GoBlockRange[] = [];
  const re = /\bgo\s+func\s*\(\s*\)\s*\{/g;
  for (const m of source.matchAll(re)) {
    const openBrace = (m.index ?? 0) + m[0].length - 1;
    ranges.push({
      name: "",
      start: m.index ?? 0,
      end: matchingBraceEnd(source, openBrace),
    });
  }
  return ranges;
}

const WEBVIEW_EVAL_CALL_RE = /\.(EvalContext|Eval)\s*\(/g;

/**
 * Page.Eval (and EvalContext) waits on a channel fulfilled by the WebView's
 * UI-thread callback. Calling it synchronously in a UI handler deadlocks
 * Windows WebView2. Only an async goroutine that also bounds the wait with a
 * context timeout (the `pushLayout` helper pattern) is allowed.
 */
export function auditGuiSyncWebViewEvalSource(
  relFile: string,
  source: string,
): Finding[] {
  if (relFile.endsWith("_test.go")) return [];
  const stripped = stripGoCommentsAndStrings(source);
  const safeBlocks = goRoutineRanges(stripped).filter((range) =>
    /\bWithTimeout\s*\(/.test(stripped.slice(range.start, range.end))
  );
  const findings: Finding[] = [];
  for (const m of stripped.matchAll(WEBVIEW_EVAL_CALL_RE)) {
    const idx = m.index ?? 0;
    if (safeBlocks.some((range) => idx >= range.start && idx < range.end)) {
      continue;
    }
    findings.push({
      ruleId: "GUI-NO-SYNC-WEBVIEW-EVAL",
      severity: "error",
      file: relFile,
      line: stripped.slice(0, idx).split("\n").length,
      message: `WebView \`${
        m[1]
      }\` is called outside an async timeout-bounded helper.`,
      why:
        "Page.Eval waits on a channel fulfilled by WebView's UI-thread callback; calling it synchronously inside a UI handler (or without a timeout) deadlocks Windows WebView2 or hangs a goroutine forever.",
      fix:
        "Dispatch through `go func()` with `context.WithTimeout(...)` and call `Page().EvalContext(ctx, code)` inside it, or call an existing async eval helper. Never call `Page.Eval` directly from a UI callback.",
    });
  }
  return findings;
}

export async function checkGuiSyncWebViewEval(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const dir = join(root, "gui");
  const findings: Finding[] = [];
  for (const file of await walkFiles(dir)) {
    if (!file.endsWith(".go") || file.endsWith("_test.go")) continue;
    const rel = relative(root, file).replaceAll("\\", "/");
    findings.push(
      ...auditGuiSyncWebViewEvalSource(rel, await Deno.readTextFile(file)),
    );
  }
  return findings;
}

const ATOMIC_WRITE_HELPER_FUNCS = new Set(["writeFileAtomic"]);

/**
 * User data, config and profile writes must go through the retrying atomic
 * helper (`writeFileAtomic` / `writeJSONAtomic` in gui/util.go), never a bare
 * `os.WriteFile`. A direct write can truncate profile.json/settings.json or
 * lose data when Windows denies the rename/open interleaving with antivirus.
 */
export function auditGuiAtomicDataWriteSource(
  relFile: string,
  source: string,
): Finding[] {
  if (relFile.endsWith("_test.go")) return [];
  const stripped = stripGoCommentsAndStrings(source);
  const funcs = goFuncRanges(stripped);
  const findings: Finding[] = [];
  for (const m of stripped.matchAll(/\bos\.WriteFile\s*\(/g)) {
    const idx = m.index ?? 0;
    const enclosing = funcs.find((f) => idx >= f.start && idx < f.end);
    if (enclosing && ATOMIC_WRITE_HELPER_FUNCS.has(enclosing.name)) continue;
    findings.push({
      ruleId: "GUI-ATOMIC-DATA-WRITE",
      severity: "error",
      file: relFile,
      line: stripped.slice(0, idx).split("\n").length,
      message: "Direct os.WriteFile in a GUI user-data/config write path.",
      why:
        "A non-atomic write can leave profile.json, settings.json or other user data truncated/corrupted if the app exits mid-write or Windows denies a concurrent rename/open (Defender, another s3si process).",
      fix:
        "Use `writeFileAtomic(path, data, mode)` or `writeJSONAtomic(path, v, mode)` from gui/util.go so writes use a unique temp file and retrying atomic rename.",
    });
  }
  return findings;
}

export async function checkGuiAtomicDataWrite(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const dir = join(root, "gui");
  const findings: Finding[] = [];
  for (const file of await walkFiles(dir)) {
    if (!file.endsWith(".go") || file.endsWith("_test.go")) continue;
    const rel = relative(root, file).replaceAll("\\", "/");
    findings.push(
      ...auditGuiAtomicDataWriteSource(rel, await Deno.readTextFile(file)),
    );
  }
  return findings;
}

export async function runStaticGuardrails(
  targetDir: string,
  opts: { skipCommands?: boolean; skipBuild?: boolean } = {},
): Promise<GuardrailReport> {
  const start = performance.now();
  const root = resolve(targetDir);

  const commands = opts.skipCommands
    ? []
    : await runToolchainChecks(root, { skipBuild: opts.skipBuild });

  const findings: Finding[] = [
    ...(await checkArchitectureBoundaries(root)),
    ...(await checkNativeUIArchitecture(root)),
    ...(await checkLivePackagingInvariants(root)),
    ...(await checkI18nInvariants(root)),
    ...(await checkAntiSlopRules(root)),
    ...(await checkCiCjkFonts(root)),
    ...(await checkCiMacosPrIsolation(root)),
    ...(await checkProofGateWiring(root)),
    ...(await checkEvalGateContract(root)),
    ...(await checkLiveNextGuardrails(root)),
    ...(await checkLivePixelAnchors(root)),
    ...(await checkVerifiedModelLoading(root)),
    ...(await checkGuiChangelogUserFacing(root)),
    ...(await checkDetectGoldenGuard(root)),
    ...(await checkGuiSyncWebViewEval(root)),
    ...(await checkGuiAtomicDataWrite(root)),
  ];

  const hasCmdFail = commands.some((c) => c.status === "fail");
  const hasErrorFinding = findings.some((f) => f.severity === "error");
  const hasWarnFinding = findings.some((f) => f.severity === "warn");

  const status = hasCmdFail || hasErrorFinding
    ? "fail"
    : hasWarnFinding
    ? "warn"
    : "pass";

  return {
    targetDir: root,
    status,
    durationMs: Math.round(performance.now() - start),
    commands,
    findings,
  };
}

/**
 * Screenshot jobs must install CJK fonts.
 *
 * `ubuntu-latest` ships no CJK fonts, so Chromium renders every Chinese,
 * Japanese and Korean glyph as a `□` tofu box. The screenshots still "pass"
 * (the diff is stable and the console is clean), which means a preview can look
 * green while being unreadable — exactly what happened on PR #149. This rule
 * makes the missing package a hard error instead of a silent visual lie.
 */
export const CI_CJK_FONT_PACKAGE = "fonts-noto-cjk";

const SCREENSHOT_COMMANDS = [
  "verify:ui",
  "verify:runtime",
];

export async function checkCiCjkFonts(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const workflows = join(root, ".github", "workflows");
  const findings: Finding[] = [];
  const entries: string[] = [];
  try {
    for await (const entry of Deno.readDir(workflows)) {
      if (entry.isFile && /\.ya?ml$/.test(entry.name)) entries.push(entry.name);
    }
  } catch {
    return findings;
  }
  entries.sort();

  for (const name of entries) {
    const rel = `.github/workflows/${name}`;
    const lines = (await Deno.readTextFile(join(workflows, name))).split("\n");
    let inJobs = false;
    let job: { name: string; line: number; body: string[] } | null = null;
    const flush = () => {
      if (job) {
        const body = job.body.join("\n");
        const runsScreenshots = SCREENSHOT_COMMANDS.some((command) =>
          body.includes(command)
        );
        if (runsScreenshots && !body.includes(CI_CJK_FONT_PACKAGE)) {
          findings.push({
            ruleId: "CI-CJK-FONTS",
            severity: "error",
            file: rel,
            line: job.line,
            message:
              `Workflow job "${job.name}" captures screenshots without ${CI_CJK_FONT_PACKAGE}.`,
            why:
              "ubuntu-latest has no CJK fonts, so Chromium renders Chinese/Japanese/Korean text as □ tofu boxes; the visual gate still passes and reviewers get an unreadable preview.",
            fix:
              `Install ${CI_CJK_FONT_PACKAGE} (plus \`fc-cache -fv\`) in that job before the screenshot step.`,
          });
        }
      }
      job = null;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^jobs:\s*$/.test(line)) {
        inJobs = true;
        continue;
      }
      if (!inJobs) continue;
      if (/^[A-Za-z]/.test(line)) {
        flush();
        inJobs = false;
        continue;
      }
      const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
      if (header) {
        flush();
        job = { name: header[1], line: i + 1, body: [] };
        continue;
      }
      job?.body.push(line);
    }
    flush();
  }
  return findings;
}

/**
 * PR workflows must not require a macOS runner.
 *
 * `macos-latest` capacity regularly starves for hours. A queued macOS job keeps
 * the PR rollup pending, which blocks the evidence gate's "wait for checks"
 * loop, auto-merge, and any human using `gh pr checks` — even though Linux,
 * Windows, check and E2E are green. macOS coverage is release/post-merge
 * signal, so a macOS job reachable from `pull_request` is a hard error.
 */
export const MACOS_RUNNER = /macos-(?:latest|\d+)/i;
export const MACOS_RUNS_ON =
  /^\s*(?:-\s*)?(?:os|runs-on):\s*[^\n]*macos-(?:latest|\d+)/mi;

interface WorkflowJob {
  name: string;
  line: number;
  body: string[];
}

function parseWorkflowJobs(lines: string[]): WorkflowJob[] {
  const jobs: WorkflowJob[] = [];
  let inJobs = false;
  let job: WorkflowJob | null = null;
  const flush = () => {
    if (job) jobs.push(job);
    job = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^[A-Za-z]/.test(line)) {
      flush();
      inJobs = false;
      continue;
    }
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (header) {
      flush();
      job = { name: header[1], line: i + 1, body: [] };
      continue;
    }
    job?.body.push(line);
  }
  flush();
  return jobs;
}

function jobCondition(body: string[]): string {
  const start = body.findIndex((line) => /^ {4}if:\s*/.test(line));
  if (start < 0) return "";
  const first = body[start].replace(/^ {4}if:\s*/, "").trim();
  if (!/^[>|][-+]?$/.test(first)) return first;
  const parts: string[] = [];
  for (let i = start + 1; i < body.length; i++) {
    if (!/^ {6,}/.test(body[i])) break;
    parts.push(body[i].trim());
  }
  return parts.join(" ");
}

/**
 * Does a job-level `if:` allow the job to run for `pull_request`?
 *
 * Conservative: unknown expressions count as reachable. Tag-only and
 * workflow_dispatch-only conditions do not fire on PRs.
 */
export function canRunOnPullRequest(condition: string): boolean {
  const value = condition.trim();
  if (!value) return true;
  if (/github\.event_name\s*!=\s*['"]pull_request['"]/i.test(value)) {
    return false;
  }
  if (/github\.event_name\s*==\s*['"]push['"]/i.test(value)) return false;
  if (
    !/pull_request/i.test(value) &&
    /(refs\/tags\/|workflow_dispatch)/.test(value)
  ) {
    return false;
  }
  return true;
}

export async function checkCiMacosPrIsolation(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const workflows = join(root, ".github", "workflows");
  const findings: Finding[] = [];
  const entries: string[] = [];
  try {
    for await (const entry of Deno.readDir(workflows)) {
      if (entry.isFile && /\.ya?ml$/.test(entry.name)) entries.push(entry.name);
    }
  } catch {
    return findings;
  }
  entries.sort();

  for (const name of entries) {
    const rel = `.github/workflows/${name}`;
    const text = await Deno.readTextFile(join(workflows, name));
    // Only workflows that can be triggered by a pull request matter here.
    if (!/\bpull_request\b/.test(text)) continue;
    for (const job of parseWorkflowJobs(text.split("\n"))) {
      const body = job.body.filter((line) => !/^\s*#/.test(line));
      if (!MACOS_RUNS_ON.test(body.join("\n"))) continue;
      if (!canRunOnPullRequest(jobCondition(body))) continue;
      findings.push({
        ruleId: "CI-MACOS-PR-ISOLATION",
        severity: "error",
        file: rel,
        line: job.line,
        message:
          `Job "${job.name}" runs on a macOS runner and is reachable from pull_request.`,
        why:
          "macos-latest capacity regularly queues for hours; a pending macOS check keeps the PR rollup (and therefore the evidence gate, auto-merge and watch_pull_request) blocked even when Linux/Windows/check/E2E are green.",
        fix:
          "Move the macOS job out of the PR path: gate it with `if: github.event_name == 'push' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/'))`, or run it in a separate push/tag-only workflow. Keep ubuntu/windows/check/E2E mandatory on PRs.",
      });
    }
  }
  return findings;
}

/**
 * The proof gate must stay wired into the PR workflow.
 *
 * PR #167 merged on green unit tests because nothing structural stopped the
 * auto-merge step from running on a `requires-external-evidence` diff. This
 * rule makes deleting (or quietly rewiring) the evidence step a `verify:static`
 * failure instead of a policy nobody re-reads:
 *
 * - `pr-evidence.yaml` must call `deno task evidence:verify`;
 * - that call must pin `--head-sha` (a stale gate would verify the wrong commit);
 * - the merge gate must re-check the raw proof artifact with `--proof`;
 * - the external-evidence label must be synced.
 */
export const PROOF_WORKFLOW = "pr-evidence.yaml";

export async function checkProofGateWiring(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const path = join(root, ".github", "workflows", PROOF_WORKFLOW);
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch {
    return [];
  }
  const findings: Finding[] = [];
  const lineOf = (needle: string): number => {
    const index = text.split("\n").findIndex((line) => line.includes(needle));
    return index < 0 ? 1 : index + 1;
  };
  const error = (needle: string, message: string, fix: string) => {
    findings.push({
      ruleId: "PROOF-GATE-WIRING",
      severity: "error",
      file: `.github/workflows/${PROOF_WORKFLOW}`,
      line: lineOf(needle),
      message,
      why:
        "Without the proof step, auto-merge is decided by green unit tests alone — exactly how PR #167 shipped real-recording regressions and PR #163 merged a release without an audit.",
      fix,
    });
  };

  if (!text.includes("deno task evidence:verify")) {
    error(
      "deno task evidence:verify",
      `${PROOF_WORKFLOW} does not run \`deno task evidence:verify\`.`,
      "Add an `evidence:verify` step to the gate job that writes `artifacts/proof-gate.json`.",
    );
  }
  if (!text.includes("--head-sha")) {
    error(
      "--head-sha",
      "`evidence:verify` is not pinned to the PR head (`--head-sha`).",
      'Pass `--head-sha "${{ github.event.pull_request.head.sha }}"` so stale evidence can never unlock a newer commit.',
    );
  }
  if (!text.includes("--proof artifacts/proof-gate.json")) {
    error(
      "--proof artifacts/proof-gate.json",
      "The auto-merge gate does not consume the raw proof artifact (`--proof`).",
      "Call `scripts/pr-evidence-gate.ts --evidence artifacts/pr-evidence.json --proof artifacts/proof-gate.json --gate` before `gh pr merge --auto`.",
    );
  }
  if (!text.includes("--human-approval")) {
    error(
      "--human-approval",
      "`evidence:verify` ignores the GitHub review state (`--human-approval`).",
      "Pass `--human-approval` so an approved external PR is reported as a manual merge instead of a silent block.",
    );
  }
  if (text.includes("--squash --auto") && !text.includes("--disable-auto")) {
    error(
      "--disable-auto",
      "Auto-merge is armed but never disarmed when the gate locks again.",
      "Call `gh pr merge --disable-auto` in the blocked branch: a push after an earlier unlock would otherwise keep auto-merge armed for a head that carries no evidence.",
    );
  }
  if (!text.includes("requires-external-evidence")) {
    error(
      "requires-external-evidence",
      `No step labels external boundaries in ${PROOF_WORKFLOW}.`,
      "Sync a `requires-external-evidence` label from `.risk.proof.boundary` so the lock is visible on the PR.",
    );
  }
  return findings;
}

const CHANGELOG_MIN_ENFORCED_VERSION: readonly [number, number, number] = [
  0,
  11,
  3,
];
const CHANGELOG_MAX_BULLET_CHARS = 220;

const CHANGELOG_TECH_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: "source or asset filename",
    re:
      /\b[\w.-]+\.(?:go|ts|tsx|js|mjs|py|onnx|json|html|yaml|yml|nix|deb|md)\b/i,
  },
  {
    label: "internal CLI flag",
    re: /(?:^|[\s(`])--[a-z][a-z0-9-]+/i,
  },
  {
    label: "internal code symbol (snake_case or property path)",
    re:
      /`(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[a-z][a-z0-9]*\.[a-z][a-z0-9.]*(?:\(\))?)`/i,
  },
  {
    label: "internal class/symbol identifier",
    re: /\b[A-Z][a-z]+[A-Z][A-Za-z0-9]+\b/,
  },
  {
    label: "internal ML/pipeline/runtime jargon",
    re:
      /\b(?:ONNX|onnxruntime|YOLO|Spatial-ROI|stride-\d+|Web Worker|DirectShow|SHA-256|golden A\/B|holdout|VOD|OCR|FSM|HMM|L[12]\b|video-models-v\d+|ffmpeg|Deno|MyGo|Vite|React|bilinear|pooling|kill_or_assist|map_open|battle_t|ms_per_frame|PR\s*#\d+)\b/i,
  },
];

function parseSemverTuple(raw: string): [number, number, number] | null {
  const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function semverGte(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/**
 * Keep `gui/CHANGELOG.md` readable for players.
 *
 * MyGo displays the release section verbatim in the in-app update dialog and on
 * GitHub Releases. Versions `<= 0.11.2` accumulated dense engineering notes
 * (`context_mnv3s_512.onnx`, `Spatial-ROI`, `BattleClockEstimator`, `SHA-256`,
 * `DirectShow`, `raw.result.kill - raw.result.assist`) that ordinary Splatoon 3
 * players cannot parse. From `0.11.3` onward, block developer jargon and
 * wall-of-text bullets deterministically in `verify:static`.
 */
export async function checkGuiChangelogUserFacing(
  targetDir: string,
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const rel = "gui/CHANGELOG.md";
  let text: string;
  try {
    text = await Deno.readTextFile(join(root, rel));
  } catch {
    return [];
  }

  const findings: Finding[] = [];
  const lines = text.split("\n");
  let activeVersion: string | null = null;
  let enforce = false;

  type Bullet = { line: number; text: string };
  const bullets: Array<Bullet & { version: string }> = [];
  let current: (Bullet & { version: string }) | null = null;

  const flush = () => {
    if (current) {
      bullets.push(current);
      current = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      flush();
      const ver = parseSemverTuple(heading[1]);
      activeVersion = heading[1].trim();
      enforce = ver !== null && semverGte(ver, CHANGELOG_MIN_ENFORCED_VERSION);
      continue;
    }
    if (!enforce || !activeVersion) continue;
    const bulletStart = line.match(/^\s*[-*]\s+(.*)$/);
    if (bulletStart) {
      flush();
      current = {
        version: activeVersion,
        line: i + 1,
        text: bulletStart[1].trim(),
      };
    } else if (current && line.trim() !== "") {
      current.text += " " + line.trim();
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();

  for (const bullet of bullets) {
    const normalized = bullet.text.replace(/\s+/g, " ").trim();
    for (const rule of CHANGELOG_TECH_PATTERNS) {
      const m = normalized.match(rule.re);
      if (m) {
        findings.push({
          ruleId: "CHANGELOG-USER-FACING",
          severity: "error",
          file: rel,
          line: bullet.line,
          message:
            `Release ${bullet.version} changelog bullet contains technical jargon (${rule.label}: "${
              m[0]
            }").`,
          why:
            "gui/CHANGELOG.md is shown verbatim to Splatoon 3 players in the in-app update popup; internal filenames, model/ML terms, code symbols and benchmark numbers are unreadable to users.",
          fix:
            "Rewrite this bullet from a player's point of view (1–2 short plain sentences describing what got smoother, more accurate, or easier to use). See the Bad/Good examples in gui/README.md.",
        });
        break;
      }
    }
    if (normalized.length > CHANGELOG_MAX_BULLET_CHARS) {
      findings.push({
        ruleId: "CHANGELOG-USER-FACING",
        severity: "error",
        file: rel,
        line: bullet.line,
        message:
          `Release ${bullet.version} changelog bullet is too long (${normalized.length} chars > ${CHANGELOG_MAX_BULLET_CHARS}).`,
        why:
          "Long multi-sentence engineering paragraphs clutter the in-app update popup and bury the user-visible change.",
        fix:
          "Keep each changelog bullet to 1–2 concise player-facing sentences (<= 220 chars). See gui/README.md for examples.",
      });
    }
  }

  return findings;
}
