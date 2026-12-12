/**
 * Test-Weakening Guard.
 *
 * A green suite means nothing if the PR also made the tests easier to satisfy.
 * Two failure modes have actually shipped here:
 *
 *   1. deleting assertions while fixing code, so the regression can never fail
 *      again;
 *   2. shrinking a stimulus or loosening a tolerance — the 17 px upward-shift
 *      case was changed to 5 px, which still "passed" while no longer covering
 *      the real one-card-pitch move.
 *
 * The guard diffs existing `*.test.ts` files between the merge base and HEAD.
 * It deliberately does not fail `verify:static`: a legitimate threshold change
 * must remain possible.  Instead it produces findings that the PR Evidence
 * pack renders in red and that force the PR into Tier 2 for human review.
 */
import { resolve } from "node:path";
import { runCmd } from "./worktree.ts";

export type TestWeakeningKind =
  | "assertion-drop"
  | "test-removed"
  | "threshold-loosened"
  | "stimulus-weakened"
  | "threshold-changed";

export interface TestFileDiff {
  path: string;
  /** Content at the merge base. A newly added test file has no baseline. */
  before: string;
  /** Content in the PR working tree. */
  after: string;
}

export interface TestWeakeningFinding {
  path: string;
  kind: TestWeakeningKind;
  /** Assertion name, test name or the constant/threshold being compared. */
  subject: string;
  before: string;
  after: string;
  message: string;
}

export interface TestWeakeningReport {
  findings: TestWeakeningFinding[];
  checkedFiles: number;
  /** Populated when the diff could not be read (no git history, no base). */
  skipped?: string;
}

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const ASSERTION_RE = /\b(assert[A-Za-z]*|expect)\s*\(/g;
const TEST_CASE_RE = /\b(?:Deno\.test|it|test)\s*\(/g;

/** Keywords whose number is an allowed error budget: a bigger number is weaker. */
const LOOSENING_RE =
  /toleran|threshold|epsilon|\beps\b|precision|max(?:imum)?|limit|slack/i;
/** Keywords whose number is the size of the stimulus the test exercises. */
const STIMULUS_RE =
  /shift|offset|displace|movement|jitter|\bpx\b|pixel|deviation/i;

const NUMBER_RE = /(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/g;
const CONST_NAME_RE =
  /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=/;
const PROPERTY_NAME_RE = /^\s*([A-Za-z_$][\w$]*)\s*:/;

function stripLineComments(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, (m) => m.replaceAll(/[^\n]/g, " "))
    .replaceAll(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

function countMatches(source: string, re: RegExp): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of source.matchAll(re)) {
    const name = match[1] ?? match[0].replace(/\s*\($/, "");
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

function total(counts: Map<string, number>): number {
  let sum = 0;
  for (const value of counts.values()) sum += value;
  return sum;
}

interface ThresholdLine {
  key: string;
  numbers: number[];
  kind: "loosening" | "stimulus" | "any";
}

/**
 * Extract numeric budgets/stiuli from lines that talk about tolerances,
 * shifts or pixels.  The key is the constant/property name when there is one,
 * otherwise a number-free skeleton of the line, so the same assertion can be
 * compared across the two revisions even if it moved down the file.
 */
function thresholdLines(source: string): Map<string, ThresholdLine> {
  const out = new Map<string, ThresholdLine>();
  const lines = stripLineComments(source).split("\n");
  for (const line of lines) {
    const loosening = LOOSENING_RE.test(line);
    const stimulus = STIMULUS_RE.test(line);
    if (!loosening && !stimulus) continue;
    const numbers = (line.match(NUMBER_RE) ?? []).map(Number);
    if (numbers.length === 0) continue;
    const names = CONST_NAME_RE.exec(line) ?? PROPERTY_NAME_RE.exec(line);
    const key = names?.[1] ??
      line.replace(NUMBER_RE, "#").replaceAll(/\s+/g, " ").trim();
    if (!key) continue;
    out.set(key, {
      key,
      numbers,
      kind: loosening && stimulus
        ? "any"
        : loosening
        ? "loosening"
        : "stimulus",
    });
  }
  return out;
}

function compareNumbers(
  file: string,
  line: ThresholdLine,
  after: ThresholdLine,
): TestWeakeningFinding[] {
  const findings: TestWeakeningFinding[] = [];
  const count = Math.min(line.numbers.length, after.numbers.length);
  for (let i = 0; i < count; i++) {
    const before = line.numbers[i];
    const now = after.numbers[i];
    if (before === now) continue;
    // Direction matters: a lower tolerance is a *tighter* test, while a lower
    // shift is a weaker stimulus.  Only the weakening direction is reported.
    const loosened = now > before;
    const weakened = now < before;
    const relevant = line.kind === "any" ||
      (line.kind === "loosening" && loosened) ||
      (line.kind === "stimulus" && weakened);
    if (!relevant) continue;
    const kind: TestWeakeningKind = line.kind === "stimulus"
      ? "stimulus-weakened"
      : line.kind === "loosening"
      ? "threshold-loosened"
      : "threshold-changed";
    findings.push({
      path: file,
      kind,
      subject: line.key,
      before: String(before),
      after: String(now),
      message: kind === "stimulus-weakened"
        ? `Test stimulus shrank: ${line.key} ${before} → ${now}`
        : kind === "threshold-loosened"
        ? `Assertion tolerance loosened: ${line.key} ${before} → ${now}`
        : `Assertion threshold changed: ${line.key} ${before} → ${now}`,
    });
  }
  return findings;
}

/**
 * Compare the assertions, test cases and tolerance numbers of two revisions of
 * one test file.  Pure so the guard is unit tested against snippets.
 */
export function analyzeTestFile(diff: TestFileDiff): TestWeakeningFinding[] {
  if (!TEST_FILE_RE.test(diff.path)) return [];
  // A brand-new test file cannot weaken an existing suite.
  if (!diff.before.trim()) return [];
  const before = stripLineComments(diff.before);
  const after = stripLineComments(diff.after);
  const findings: TestWeakeningFinding[] = [];

  const beforeAsserts = countMatches(before, ASSERTION_RE);
  const afterAsserts = countMatches(after, ASSERTION_RE);
  for (const [name, count] of beforeAsserts) {
    const now = afterAsserts.get(name) ?? 0;
    if (now >= count) continue;
    findings.push({
      path: diff.path,
      kind: "assertion-drop",
      subject: name,
      before: String(count),
      after: String(now),
      message: `Assertions removed: ${name} ${count} → ${now}`,
    });
  }
  if (total(afterAsserts) < total(beforeAsserts)) {
    // A same-name count already explains the drop; only add a summary when the
    // assertions were deleted wholesale under renamed helpers.
    const covered = findings.length > 0;
    if (!covered) {
      findings.push({
        path: diff.path,
        kind: "assertion-drop",
        subject: "assertions",
        before: String(total(beforeAsserts)),
        after: String(total(afterAsserts)),
        message: `Assertion count dropped: ${total(beforeAsserts)} → ${
          total(afterAsserts)
        }`,
      });
    }
  }

  const beforeTests = countMatches(before, TEST_CASE_RE);
  const afterTests = countMatches(after, TEST_CASE_RE);
  const removed = total(beforeTests) - total(afterTests);
  if (removed > 0) {
    findings.push({
      path: diff.path,
      kind: "test-removed",
      subject: "test cases",
      before: String(total(beforeTests)),
      after: String(total(afterTests)),
      message: `Test cases removed: ${total(beforeTests)} → ${
        total(afterTests)
      }`,
    });
  }

  const beforeThresholds = thresholdLines(diff.before);
  const afterThresholds = thresholdLines(diff.after);
  for (const [key, line] of beforeThresholds) {
    const now = afterThresholds.get(key);
    if (!now) continue;
    findings.push(...compareNumbers(diff.path, line, now));
  }

  return findings;
}

export function analyzeTestWeakening(
  files: readonly TestFileDiff[],
): TestWeakeningReport {
  const findings: TestWeakeningFinding[] = [];
  let checkedFiles = 0;
  for (const file of files) {
    if (!TEST_FILE_RE.test(file.path)) continue;
    checkedFiles++;
    findings.push(...analyzeTestFile(file));
  }
  findings.sort((a, b) =>
    a.path.localeCompare(b.path) ||
    a.kind.localeCompare(b.kind) ||
    a.subject.localeCompare(b.subject)
  );
  return { findings, checkedFiles };
}

export function summarizeTestWeakening(
  report: TestWeakeningReport,
): string {
  const counts = new Map<TestWeakeningKind, number>();
  for (const finding of report.findings) {
    counts.set(finding.kind, (counts.get(finding.kind) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([kind, count]) =>
    `${kind}=${count}`
  );
  return `${report.findings.length} finding(s) in ${report.checkedFiles} test file(s)${
    parts.length ? ` (${parts.join(", ")})` : ""
  }`;
}

function gitError(
  res: { ok: boolean; stderr: string },
  fallback: string,
): string {
  return res.stderr.trim() || fallback;
}

/**
 * Read the merge-base and HEAD revisions of every changed test file and run
 * `analyzeTestWeakening`.  Missing history is reported as `skipped`, never as
 * a failure: a bare local checkout has no `origin/main`, and evidence for such
 * a run simply has no diff to judge.
 */
export async function collectTestWeakening(
  targetDir: string,
  baseRef = "origin/main",
): Promise<TestWeakeningReport> {
  const root = resolve(targetDir);
  const mergeBase = await runCmd("git", ["merge-base", "HEAD", baseRef], root);
  if (!mergeBase.ok) {
    return {
      findings: [],
      checkedFiles: 0,
      skipped: `no merge base with ${baseRef}: ${
        gitError(mergeBase, "git merge-base failed")
      }`,
    };
  }
  const base = mergeBase.stdout.trim();
  const changed = await runCmd(
    "git",
    ["diff", "--name-only", `${base}..HEAD`, "--", "*.test.ts", "*.spec.ts"],
    root,
  );
  if (!changed.ok) {
    return {
      findings: [],
      checkedFiles: 0,
      skipped: `git diff failed: ${gitError(changed, "git diff failed")}`,
    };
  }

  const paths = [
    ...new Set(
      changed.stdout.split("\n").map((line) => line.trim()).filter(Boolean),
    ),
  ].sort();
  const diffs: TestFileDiff[] = [];
  for (const path of paths) {
    const before = await runCmd("git", ["show", `${base}:${path}`], root);
    if (!before.ok) continue; // newly added test file
    let after = "";
    try {
      after = await Deno.readTextFile(resolve(root, path));
    } catch {
      // Deleted file: the empty side still proves assertions/tests vanished.
      after = "";
    }
    diffs.push({ path, before: before.stdout, after });
  }
  return analyzeTestWeakening(diffs);
}
