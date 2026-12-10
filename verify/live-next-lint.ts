/**
 * Helpful lint errors for `video-analyzer/live_next/`.
 *
 * Two failure modes used to be fixed by patching a symptom instead of the
 * cause:
 *
 * 1. A new 1920x1080 pixel literal is added for "this one recording".  The
 *    literal survives that capture and breaks on the next layout/scale.  The
 *    existing measured boxes are registered in a baseline; new ones fail with
 *    directions to `layout.ts` / `overlay-layout.ts` or the visual capsule
 *    boundary in `feed_cards.ts`.
 * 2. A clipped verb fragment is appended to `KILL_PREFIXES` because the text
 *    ROI cut the first glyph.  The fragment matches unrelated rows and hides
 *    the real bug.  The error points at the crop, not the verb table.
 *
 * Run standalone:
 *   deno run -A verify/live-next-lint.ts [--json] [--strict]
 *   deno run -A verify/live-next-lint.ts --write-baseline
 *
 * It is also part of `deno task verify:static`.
 */

import { join, relative, resolve } from "node:path";
import type { Finding } from "./types.ts";

const LIVE_DIR = join("video-analyzer", "live_next");
const BASELINE_PATH = join("verify", "live-next-lint.baseline.json");

type PixelBaselineEntry = { file: string; line: string };

type Baseline = {
  version: 1;
  note: string;
  /** Ratchet: the registry may shrink, but not grow without review. */
  pixel_line_budget: number;
  pixel_coordinate_lines: PixelBaselineEntry[];
  /** Scoped legacy truncated verbs that are grandfathered, never extendable. */
  truncated_verb_allowlist: Array<{ file: string; value: string }>;
};

const EMPTY_BASELINE: Baseline = {
  version: 1,
  note: "",
  pixel_line_budget: 0,
  pixel_coordinate_lines: [],
  truncated_verb_allowlist: [],
};

/** Numeric literal long enough to be a measured pixel coordinate. */
const PIXEL_NUMBER_RE = /(?<![\w.$])(\d{2,4})(?![\w.])/g;
/**
 * A line is coordinate-shaped only when it also mentions geometry.  This
 * deliberately avoids flagging ordinary counts and thresholds; the baseline
 * then locks the measured legacy boxes line by line.
 */
const PIXEL_CONTEXT_RE =
  /(?:\b(?:x0|x1|x2|y0|y1|y2|left|right|top|bottom|width|height|crop|roi|rect|offset|slot|row|col|column|band|region|icon|anchor|tile|pitch|centre|center)\b|\.sub\(|1920|1080)/i;

function stripComments(source: string): string {
  // Preserve line numbers: replace comments with whitespace, not with "".
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, (match) => match.replaceAll(/[^\n]/g, " "))
    .replaceAll(/\/\/[^\n]*/g, (match) => " ".repeat(match.length));
}

function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function isPixelLine(line: string): boolean {
  if (!PIXEL_CONTEXT_RE.test(line)) return false;
  for (const match of line.matchAll(PIXEL_NUMBER_RE)) {
    const value = Number(match[1]);
    if (value >= 20) return true;
  }
  return false;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function walkTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  if (!(await exists(dir))) return out;
  for await (const entry of Deno.readDir(dir)) {
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      out.push(...(await walkTsFiles(full)));
    } else if (entry.isFile && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function baselineKey(rel: string, line: string): string {
  return `${rel}\u0000${normalizeLine(line)}`;
}

async function loadBaseline(root: string): Promise<Baseline> {
  const path = join(root, BASELINE_PATH);
  if (!(await exists(path))) return { ...EMPTY_BASELINE };
  const raw = JSON.parse(await Deno.readTextFile(path)) as Baseline;
  return {
    version: 1,
    note: raw.note ?? "",
    pixel_line_budget: raw.pixel_line_budget ??
      (raw.pixel_coordinate_lines?.length ?? 0),
    pixel_coordinate_lines: raw.pixel_coordinate_lines ?? [],
    truncated_verb_allowlist: raw.truncated_verb_allowlist ?? [],
  };
}

/** Every coordinate-shaped line currently in live_next, for the baseline. */
export async function collectPixelLines(
  root: string,
): Promise<PixelBaselineEntry[]> {
  const dir = join(root, LIVE_DIR);
  const entries: PixelBaselineEntry[] = [];
  for (const file of await walkTsFiles(dir)) {
    if (file.endsWith(".test.ts")) continue;
    const rel = relative(root, file).replaceAll("\\", "/");
    const lines = stripComments(await Deno.readTextFile(file)).split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!isPixelLine(lines[i])) continue;
      entries.push({ file: rel, line: normalizeLine(lines[i]) });
    }
  }
  return entries.sort((a, b) =>
    a.file.localeCompare(b.file) || a.line.localeCompare(b.line)
  );
}

/** One `const NAME = [ ... ]` literal with its line offset and string values. */
type ArrayLiteral = {
  name: string;
  line: number;
  values: string[];
};

function findArrayLiterals(source: string, names: RegExp): ArrayLiteral[] {
  const out: ArrayLiteral[] = [];
  const declaration =
    /\b(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*(?::[^=]+)?=\s*\[/g;
  for (const match of source.matchAll(declaration)) {
    const name = match[1];
    if (!names.test(name)) continue;
    const open = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < source.length; i++) {
      const ch = source[i];
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) continue;
    const body = source.slice(open + 1, close);
    const values: string[] = [];
    for (
      const literal of body.matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g)
    ) {
      values.push(literal[1] ?? literal[2] ?? "");
    }
    const line = source.slice(0, match.index ?? 0).split("\n").length;
    out.push({ name, line, values });
  }
  return out;
}

function isSubsequence(shorter: string, longer: string): boolean {
  let index = 0;
  for (const ch of longer) {
    if (ch === shorter[index]) index++;
    if (index === shorter.length) return true;
  }
  return shorter.length === 0;
}

/**
 * A clipped verb is a proper suffix of a fuller verb (`到了` ⊂ `击倒了`) or a
 * non-prefix subsequence (`击了` ⊂ `击倒了`).  A real shorter verb (`击倒`) is a
 * prefix of the fuller form and is allowed.
 */
function isTruncatedVerb(value: string, siblings: string[]): boolean {
  const chars = [...value];
  if (chars.length < 2) return true;
  // A two-glyph form that carries the 了 particle must be the head of the
  // fuller verb (`击倒` ⊂ `击倒了`); a tail (`倒了`), a homophone misread
  // (`到了` for 击倒了) or a middle fragment (`击了`) is not a verb.
  if (chars.length === 2 && value.includes("了")) {
    const headOfLonger = siblings.some((other) =>
      other !== value && other.startsWith(value)
    );
    if (!headOfLonger) return true;
  }
  for (const other of siblings) {
    if (other === value) continue;
    const longer = [...other];
    if (longer.length <= chars.length) continue;
    if (other.endsWith(value)) return true;
    if (
      isSubsequence(value, other) && !other.startsWith(value) &&
      !value.startsWith(other)
    ) {
      return true;
    }
  }
  return false;
}

export async function checkLiveNextGuardrails(
  targetDir: string,
  opts: { writeBaseline?: boolean } = {},
): Promise<Finding[]> {
  const root = resolve(targetDir);
  const dir = join(root, LIVE_DIR);
  if (!(await exists(dir))) return [];

  const files = await walkTsFiles(dir);
  if (opts.writeBaseline) {
    const pixelLines = await collectPixelLines(root);
    await Deno.mkdir(join(root, "verify"), { recursive: true });
    const baseline: Baseline = {
      version: 1,
      note:
        "Measured 1920x1080 pixel coordinates that predate the normalized-geometry rule. Do not add entries for new code; use layout.ts or the visual feed-card ROI instead.",
      pixel_line_budget: pixelLines.length,
      pixel_coordinate_lines: pixelLines,
      truncated_verb_allowlist: [
        {
          file: "video-analyzer/live_next/ocr.ts",
          value: "倒了",
        },
        {
          file: "video-analyzer/live_next/ocr.ts",
          value: "到了",
        },
        {
          file: "video-analyzer/live_next/ocr.ts",
          value: "击了",
        },
      ],
    };
    await Deno.writeTextFile(
      join(root, BASELINE_PATH),
      JSON.stringify(baseline, null, 2) + "\n",
    );
  }

  const baseline = await loadBaseline(root);
  const allowedPixel = new Set(
    baseline.pixel_coordinate_lines.map((entry) =>
      baselineKey(entry.file, entry.line)
    ),
  );
  const findings: Finding[] = [];
  const collectedPixel: PixelBaselineEntry[] = [];

  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\", "/");
    if (file.endsWith(".test.ts")) continue;
    const source = await Deno.readTextFile(file);
    const cleaned = stripComments(source);
    const lines = cleaned.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!isPixelLine(line)) continue;
      collectedPixel.push({ file: rel, line: normalizeLine(line) });
      if (allowedPixel.has(baselineKey(rel, line))) continue;
      findings.push({
        ruleId: "LIVE-PIXEL-MAGIC",
        severity: "error",
        file: rel,
        line: i + 1,
        message: `Hard-coded 1920x1080 pixel coordinate in ${rel}:${i + 1}: "${
          normalizeLine(line)
        }".`,
        why:
          "A coordinate measured on one capture does not survive a different recording, window scale or HUD offset. The 855/800 feed-column clipping and the 1080p death-box misses both came from literals like this.",
        fix:
          "Use the normalized geometry in `layout.ts` / `overlay-layout.ts`, or derive the ROI from the detected capsule (`detectFeedCards()` / `FeedCard.textX1`). If this is a genuinely registered legacy coordinate, add the exact line to `verify/live-next-lint.baseline.json` with a code comment explaining why it cannot be normalized.",
      });
    }

    const tables = findArrayLiterals(cleaned, /(?:PREFIX|MARKER)/i);
    for (const table of tables) {
      for (const value of table.values) {
        if (!isTruncatedVerb(value, table.values)) continue;
        const allowed = baseline.truncated_verb_allowlist.some((entry) =>
          entry.file === rel && entry.value === value
        );
        findings.push({
          ruleId: "LIVE-TRUNCATED-VERB",
          severity: allowed ? "info" : "error",
          file: rel,
          line: table.line,
          message: allowed
            ? `Legacy clipped verb "${value}" in ${table.name}; do not add more.`
            : `"${value}" in ${table.name} is a clipped fragment, not a verb.`,
          why:
            "A fragment matches unrelated rows and hides the real OCR failure: the feed text ROI clipped the first glyph. Adding another prefix is the patch that keeps coming back.",
          fix:
            "Do not extend the verb table. Fix the visual crop: derive the text ROI from `detectFeedCards()` / the capsule boundary, and add the clipped frame as a regression in `feed_cards.test.ts` or `ocr.test.ts`. If the shorter form is a real verb (a prefix of the fuller form), keep it; only tails/fragments are rejected.",
        });
      }
    }
  }

  // The registry may shrink, never grow silently.  A new literal is already
  // an error above; this catches "fix" attempts that also add it to the
  // baseline without a reviewable budget change.
  if (
    baseline.pixel_coordinate_lines.length > 0 &&
    collectedPixel.length > baseline.pixel_line_budget
  ) {
    findings.push({
      ruleId: "LIVE-PIXEL-BUDGET",
      severity: "error",
      file: join("verify", "live-next-lint.baseline.json"),
      line: 1,
      message:
        `live_next now has ${collectedPixel.length} coordinate-shaped lines, above the registered budget ${baseline.pixel_line_budget}.`,
      why:
        "Growing the baseline is the same patch as adding a magic number, only hidden one file away.",
      fix:
        "Remove the literal and use normalized geometry. If a line truly is a legacy measured box, change the budget in the same reviewed diff and explain why it cannot be derived.",
    });
  }
  const collectedCounts = new Map<string, number>();
  for (const entry of collectedPixel) {
    const key = baselineKey(entry.file, entry.line);
    collectedCounts.set(key, (collectedCounts.get(key) ?? 0) + 1);
  }
  for (const entry of baseline.pixel_coordinate_lines) {
    const key = baselineKey(entry.file, entry.line);
    const count = collectedCounts.get(key) ?? 0;
    if (count === 0) {
      findings.push({
        ruleId: "LIVE-PIXEL-BASELINE-STALE",
        severity: "warn",
        file: join("verify", "live-next-lint.baseline.json"),
        line: 1,
        message:
          `Baseline entry no longer exists in ${entry.file}: "${entry.line}".`,
        why:
          "A stale registry hides the real coordinate budget and lets unrelated additions slip under the old total.",
        fix:
          "Run `deno task verify:live-lint -- --write-baseline` after reviewing that the line was removed or normalized.",
      });
    }
  }

  return findings;
}

function printFindings(findings: Finding[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify(findings, null, 2));
    return;
  }
  if (!findings.length) {
    console.log("live-next lint: no findings");
    return;
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  const infos = findings.filter((f) => f.severity === "info").length;
  console.log(
    `live-next lint: ${findings.length} finding(s) (${errors} error, ${warnings} warn, ${infos} info)`,
  );
  for (const finding of findings) {
    console.log(
      `  [${finding.severity.toUpperCase()}] ${finding.ruleId} ${
        finding.file ?? ""
      }:${finding.line ?? 0}`,
    );
    console.log(`    ${finding.message}`);
    console.log(`    Why: ${finding.why}`);
    console.log(`    Fix: ${finding.fix}`);
  }
}

if (import.meta.main) {
  const args = new Set(Deno.args);
  const json = args.has("--json");
  const root = resolve(
    Deno.args.find((arg) => !arg.startsWith("--")) ?? Deno.cwd(),
  );
  if (args.has("--write-baseline")) {
    await checkLiveNextGuardrails(root, { writeBaseline: true });
    console.log(`wrote ${join(root, BASELINE_PATH)}`);
    Deno.exit(0);
  }
  const findings = await checkLiveNextGuardrails(root);
  printFindings(findings, json);
  const hasError = findings.some((finding) => finding.severity === "error");
  const hasWarn = findings.some((finding) => finding.severity === "warn");
  if (hasError || (args.has("--strict") && hasWarn)) Deno.exit(1);
}

// Keep the imported path helpers used by tests/CLI explicit.
export { BASELINE_PATH };
