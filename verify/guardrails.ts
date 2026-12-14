import { join, relative, resolve } from "node:path";
import type { CommandCheckResult, Finding, GuardrailReport } from "./types.ts";
import { checkLiveNextGuardrails } from "./live-next-lint.ts";
import { runCmd } from "./worktree.ts";
import { auditManifest } from "../video-analyzer/eval/train_audit_gate.ts";
import { auditEvalReport } from "../video-analyzer/eval/eval_report.ts";

// Live runtime sources plus the two HTML pages; no models or binaries.  The
// four-mode objective/rule OCR adds ~55 KB of source on top of the special-HUD
// work, and the capture-drop counter plus the health verdict add ~13 KB.  The
// assist event refactor adds ~36 KB (domain_types + playfield_clock +
// assist_episodes + assist_events), so the budget moves from 680 KiB to 736 KiB:
// still a sub-1 MB install, with ~27 KB of headroom for the next feature.
const LIVE_BUNDLE_MAX_BYTES = 736 * 1024;
const REACT_FILE_MAX_LINES = 1200;
const REACT_FRAMEWORK_PREFIX = "gui/src/framework/";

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
    outputTail: res.ok ? undefined : tailText(combined, 45),
  };
}

export async function runToolchainChecks(
  targetDir: string,
  opts: { skipBuild?: boolean } = {},
): Promise<CommandCheckResult[]> {
  const results: CommandCheckResult[] = [];
  const root = resolve(targetDir);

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
    if (scripts["typecheck"]) {
      results.push(
        await execCheck(
          "gui-typecheck",
          "GUI TypeScript check",
          "npm",
          ["run", "typecheck"],
          guiDir,
        ),
      );
    }
    if (!opts.skipBuild && scripts["build:web"]) {
      results.push(
        await execCheck(
          "gui-build-web",
          "GUI Vite production build",
          "npm",
          ["run", "build:web"],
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
    {
      dir: join(root, "gui", "src"),
      name: "gui-renderer",
      forbid: (spec, resolvedPosix) => {
        if (
          spec.startsWith("node:") ||
          spec.startsWith("jsr:") ||
          spec.startsWith("npm:")
        ) {
          return `Browser renderer (gui/src/) cannot import host runtime specifier "${spec}".`;
        }
        if (
          spec.startsWith(".") &&
          !resolvedPosix.startsWith("gui/src/")
        ) {
          return `Browser renderer (gui/src/) escaped boundary to "${resolvedPosix}".`;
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

export async function checkMyGoContractParity(
  targetDir: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const root = resolve(targetDir);
  const serviceGoPath = join(root, "gui", "service.go");
  const mygoTsPath = join(root, "gui", "src", "mygo.ts");
  if (!(await exists(serviceGoPath)) || !(await exists(mygoTsPath))) {
    return findings;
  }

  const serviceGo = await Deno.readTextFile(serviceGoPath);
  const mygoTs = await Deno.readTextFile(mygoTsPath);

  const goMethods = new Map<string, number>();
  const goMethodRe =
    /^func\s+\(\w+\s+\*Service\)\s+([A-Z][A-Za-z0-9_]*)\s*\(/gm;
  for (const m of serviceGo.matchAll(goMethodRe)) {
    const line = serviceGo.slice(0, m.index ?? 0).split("\n").length;
    goMethods.set(m[1], line);
  }

  const tsMethods = new Map<string, number>();
  const tsMethodRe = /bind<[^>]*>\(\s*"S3SI\.([A-Za-z0-9_]+)"/g;
  for (const m of mygoTs.matchAll(tsMethodRe)) {
    const line = mygoTs.slice(0, m.index ?? 0).split("\n").length;
    tsMethods.set(m[1], line);
  }

  for (const [method, line] of goMethods) {
    if (!tsMethods.has(method)) {
      findings.push({
        ruleId: "CONTRACT-MYGO-RPC",
        severity: "error",
        file: "gui/service.go",
        line,
        message:
          `Go Service method S3SI.${method} is missing from gui/src/mygo.ts.`,
        why:
          "Stale or missing TypeScript bindings cause runtime RPC mismatches between the Go backend and React frontend.",
        fix:
          "Run `cd gui && npm run generate` (or update gui/src/mygo.ts) so Go Service methods and TS bindings stay 1:1.",
      });
    }
  }

  for (const [method, line] of tsMethods) {
    if (!goMethods.has(method)) {
      findings.push({
        ruleId: "CONTRACT-MYGO-RPC",
        severity: "error",
        file: "gui/src/mygo.ts",
        line,
        message:
          `TypeScript binding S3SI.${method} has no matching Go method in gui/service.go.`,
        why:
          "Calling an unimplemented MyGo RPC throws a runtime CallError when triggered in the desktop app.",
        fix:
          "Implement the method on `*Service` in gui/service.go or regenerate gui/src/mygo.ts to remove the dead binding.",
      });
    }
  }

  // Also check Go events (`mygo.NewEvent[T]("name")`, including slice types like `[]ProfileView`).
  const goEvents = new Map<string, { file: string; line: number }>();
  const guiFiles = await walkFiles(join(root, "gui"));
  const goEventRe = /mygo\.NewEvent\[(?:\[\])?[^\]]+\]\(\s*"([^"]+)"\s*\)/g;
  for (const file of guiFiles) {
    if (!file.endsWith(".go") || file.endsWith("_test.go")) continue;
    const text = await Deno.readTextFile(file);
    const rel = relative(root, file).replaceAll("\\", "/");
    for (const m of text.matchAll(goEventRe)) {
      const line = text.slice(0, m.index ?? 0).split("\n").length;
      goEvents.set(m[1], { file: rel, line });
    }
  }

  const tsEvents = new Map<string, number>();
  const tsEventRe = /event<[^>]+>\(\s*"([^"]+)"\s*\)/g;
  for (const m of mygoTs.matchAll(tsEventRe)) {
    const line = mygoTs.slice(0, m.index ?? 0).split("\n").length;
    tsEvents.set(m[1], line);
  }

  for (const [ev, loc] of goEvents) {
    if (!tsEvents.has(ev)) {
      findings.push({
        ruleId: "CONTRACT-MYGO-EVENT",
        severity: "error",
        file: loc.file,
        line: loc.line,
        message: `Go event "${ev}" is not declared in gui/src/mygo.ts.`,
        why: "Frontend subscribers cannot receive undocumented backend events.",
        fix:
          "Regenerate gui/src/mygo.ts so every Go mygo.NewEvent has a typed frontend binding.",
      });
    }
  }
  for (const [ev, line] of tsEvents) {
    if (!goEvents.has(ev)) {
      findings.push({
        ruleId: "CONTRACT-MYGO-EVENT",
        severity: "error",
        file: "gui/src/mygo.ts",
        line,
        message:
          `TypeScript event "${ev}" has no matching mygo.NewEvent in gui/*.go.`,
        why: "Subscribing to a nonexistent event channel silently never fires.",
        fix:
          "Remove the stale event binding or add the corresponding mygo.NewEvent in Go.",
      });
    }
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
  let totalBytes = 0;
  for (const full of actualFiles) {
    const rel = relative(liveOutDir, full).replaceAll("\\", "/");
    const stat = await Deno.stat(full);
    totalBytes += stat.size;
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

  if (totalBytes > LIVE_BUNDLE_MAX_BYTES) {
    findings.push({
      ruleId: "PACKAGING-LIVE-SIZE",
      severity: "error",
      file: "gui/resources/live/",
      message:
        `Live bundle size (${totalBytes} B) exceeds budget (${LIVE_BUNDLE_MAX_BYTES} B).`,
      why:
        "Non-live GUI installers ship gui/resources/live/; keeping it small guarantees negligible installer overhead.",
      fix:
        "Inspect gui/scripts/build-live.ts to ensure large assets are downloaded on demand rather than bundled.",
    });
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
  const i18nDir = join(root, "gui", "src", "i18n");
  if (!(await exists(i18nDir))) return findings;

  const langs = ["zh-CN", "en", "ja"];
  const dicts: Record<string, Record<string, string>> = {};

  for (const lang of langs) {
    const filePath = join(i18nDir, `${lang}.json`);
    const rel = `gui/src/i18n/${lang}.json`;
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
    const rel = `gui/src/i18n/${lang}.json`;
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
            "gui/src/i18n/index.ts translates backend Go strings via tb() pattern lookup; unmatched strings leak untranslated Chinese into English and Japanese UIs.",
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
    join(root, "gui", "src"),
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

      // Enforce strict React architecture in gui/src/:
      // 1) Keep UI component files modular (no mega-files > REACT_FILE_MAX_LINES).
      // 2) Forbid direct useEffect / useLayoutEffect in product code — only vetted
      //    framework primitives under gui/src/framework/ may wrap React effects.
      // 3) Inside gui/src/framework/, enforce cleanup on timers/listeners/events.
      if (rel.startsWith("gui/src/")) {
        if (rel.endsWith(".tsx")) {
          const lines = text.split("\n");
          if (lines.length > REACT_FILE_MAX_LINES) {
            findings.push({
              ruleId: "ANTI-SLOP-MONOLITH",
              severity: "error",
              file: rel,
              line: 1,
              message:
                `${rel} has ${lines.length} lines (max allowed: ${REACT_FILE_MAX_LINES}).`,
              why:
                "Mega-files weaken architectural boundaries and cause agents to copy local ad-hoc patterns instead of reusable modules.",
              fix:
                "Split self-contained components and workspaces (e.g., gui/src/components/, gui/src/profiles/, gui/src/live/) so each TSX module stays concise.",
            });
          }
        }
        if (rel.startsWith(REACT_FRAMEWORK_PREFIX)) {
          findings.push(...auditReactEffects(rel, text));
        } else {
          findings.push(...forbidProductUseEffect(rel, text));
        }
      }
    }
  }

  // Flag static `.part` temporary download paths that can collide under concurrent restarts.
  findings.push(...(await checkFixedPartTempFiles(root)));

  return findings;
}

function stripJsComments(source: string): string {
  // Replace comments with equal-length spaces/newlines so line numbers stay exact.
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, (m) => m.replaceAll(/[^\n]/g, " "))
    .replaceAll(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

export function forbidProductUseEffect(
  relFile: string,
  source: string,
): Finding[] {
  const findings: Finding[] = [];
  const cleaned = stripJsComments(source);
  const re =
    /\b(?:React\.)?use(?:Layout)?Effect\s*\(|import\s+(?!type\b)[\s\S]*?\buse(?:Layout)?Effect\b[\s\S]*?from\s*["']react["']/g;

  for (const m of cleaned.matchAll(re)) {
    const line = cleaned.slice(0, m.index ?? 0).split("\n").length;
    const isImport = m[0].startsWith("import");
    findings.push({
      ruleId: "NO-REACT-USE-EFFECT",
      severity: "error",
      file: relFile,
      line,
      message: isImport
        ? "Direct import of useEffect / useLayoutEffect is forbidden in product code."
        : "Direct call to useEffect / useLayoutEffect is forbidden in product code.",
      why:
        "Product-level useEffect chains create stale-state races, duplicated synchronization logic, and leaked timers/subscriptions. Only vetted framework primitives in gui/src/framework/ may wrap React effects.",
      fix:
        "Eliminate the effect (derive values during render, sync inside event handlers, or key-reset dialogs) or use/add a clean reusable primitive under gui/src/framework/. Do not alias or bypass this rule.",
    });
  }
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
  "video-analyzer/eval/train_audit_gate.ts",
  "video-analyzer/eval/train_audit_gate.test.ts",
  "video-analyzer/eval/truth_schema.ts",
  "video-analyzer/eval/truth_schema.test.ts",
  "video-analyzer/eval/eval_report.ts",
  "video-analyzer/eval/eval_report.test.ts",
  "video-analyzer/eval/eval_report_gate.ts",
  `${EVAL_FIXTURES}/clean.json`,
  `${EVAL_FIXTURES}/leak_train_val.json`,
  `${EVAL_FIXTURES}/fold_holdout.json`,
  `${EVAL_FIXTURES}/report_complete.json`,
  `${EVAL_FIXTURES}/report_incomplete.json`,
];

/**
 * Learning/eval gates are code, not a checklist in a doc.
 *
 * This rule proves on every `verify:static` run that:
 *   - the leakage gate, truth boundary and report contract still exist,
 *   - they are wired into `deno task check` / `verify:self`,
 *   - the clean fixture passes while the leaky fixture fails with the right id,
 *   - an incomplete visual-eval report is rejected.
 *
 * Removing or weakening a gate therefore turns the static check red instead of
 * silently letting `train-on-test` back into the training loop.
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
          "video-analyzer/eval/train_audit_gate.ts",
          "`deno task check` must typecheck the leakage gate",
        ],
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
          "audit:train",
          "train_audit_gate.ts",
          "`deno task audit:train` must run the leakage gate",
        ],
        [
          "audit:eval-report",
          "eval_report_gate.ts",
          "`deno task audit:eval-report` must run the report gate",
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
    const clean = auditManifest(await readFixture("clean.json"));
    if (clean.verdict !== "pass" || clean.exit_code !== 0) {
      findings.push({
        ruleId: "EVAL-GATE-BEHAVIOR",
        severity: "error",
        file: `${EVAL_FIXTURES}/clean.json`,
        message: `Clean split fixture no longer passes (${clean.verdict}).`,
        why:
          "A false positive would force teams to bypass the gate; the clean fixture pins the accepted shape.",
        fix:
          "Keep the clean fixture free of shared recordings and re-run `deno task verify:self`.",
      });
    }

    const leak = auditManifest(await readFixture("leak_train_val.json"));
    const ids = leak.conflicts.map((conflict) => conflict.video_id);
    if (
      leak.verdict !== "fail" || leak.exit_code === 0 ||
      !ids.includes("2026-11-29_07-04-37")
    ) {
      findings.push({
        ruleId: "EVAL-GATE-BEHAVIOR",
        severity: "error",
        file: `${EVAL_FIXTURES}/leak_train_val.json`,
        message:
          "The train/val leakage fixture is no longer rejected with its video_id.",
        why:
          "If the negative fixture passes, the exact train-on-test failure this gate exists for is unguarded.",
        fix:
          "Restore conflict detection in train_audit_gate.ts and list every conflicting video_id.",
      });
    }

    const fold = auditManifest(await readFixture("fold_holdout.json"));
    if (fold.mode !== "kfold" || fold.verdict !== "pass") {
      findings.push({
        ruleId: "EVAL-GATE-BEHAVIOR",
        severity: "error",
        file: `${EVAL_FIXTURES}/fold_holdout.json`,
        message:
          `Recording-level K-fold fixture no longer passes (${fold.verdict}).`,
        why:
          "Hold-out grouping must stay valid so a recording never straddles train and val folds.",
        fix: "Fix fold auditing in train_audit_gate.ts.",
      });
    }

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
    ...(await checkMyGoContractParity(root)),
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
