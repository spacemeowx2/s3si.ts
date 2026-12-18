/**
 * Feature Map tree drift check (`deno task verify:features`).
 *
 * The project-level verification skill lives under
 * `.agents/skills/verify-s3si/`. Its behavior inventory is a set of markdown
 * leaves indexed by `references/features/README.md`. This check keeps the tree
 * from drifting:
 *
 *   - README index links and leaf files are 1-to-1 (no missing/dangling/dup);
 *   - `multi-surface-journeys.md` exists, is linked, and is the final entry;
 *   - every feature leaf has exactly the four contract H2s, in order, with
 *     non-empty bodies;
 *   - SKILL.md exists with the expected frontmatter name and AGENTS.md links
 *     the skill (thin entry);
 *   - no extra stray markdown files exist in the features directory.
 */
import { join, resolve } from "node:path";

export const SKILL_NAME = "verify-s3si";
export const SKILL_REL = `.agents/skills/${SKILL_NAME}`;
export const FEATURES_REL = `${SKILL_REL}/references/features`;
export const JOURNEYS_FILE = "multi-surface-journeys.md";
export const FEATURE_H2S = [
  "Sub-features",
  "How to get to it (user POV)",
  `Driving it with ${SKILL_NAME}`,
  "Gotchas",
] as const;

export interface SkillTreeIssue {
  code:
    | "SKILL-MISSING"
    | "SKILL-FRONTMATTER"
    | "AGENTS-ENTRY-MISSING"
    | "README-MISSING"
    | "JOURNEYS-MISSING"
    | "LEAF-NOT-IN-INDEX"
    | "INDEX-DANGLING"
    | "INDEX-DUPLICATE"
    | "INDEX-NOT-ONE-TO-ONE"
    | "JOURNEYS-NOT-LAST"
    | "LEAF-STRUCTURE"
    | "LEAF-H2S"
    | "LEAF-EMPTY-SECTION";
  file: string;
  message: string;
  fix: string;
}

export interface SkillTreeReport {
  ok: boolean;
  root: string;
  leaves: string[];
  journeys: string | null;
  issues: SkillTreeIssue[];
}

const REPO_ROOT = resolve(import.meta.dirname ?? ".", "..");

function issue(
  code: SkillTreeIssue["code"],
  file: string,
  message: string,
  fix: string,
): SkillTreeIssue {
  return { code, file, message, fix };
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Split markdown into lines, blanking fenced code blocks for structure scans. */
function scanLines(text: string): Array<{ raw: string; visible: boolean }> {
  let inFence = false;
  let fence = "";
  return text.split("\n").map((raw) => {
    const trimmed = raw.trim();
    const match = /^(`{3,}|~{3,})/.exec(trimmed);
    if (match) {
      if (!inFence) {
        inFence = true;
        fence = match[1][0];
        return { raw, visible: false };
      }
      if (matchedFence(trimmed, fence)) {
        inFence = false;
        fence = "";
        return { raw, visible: false };
      }
    }
    return { raw, visible: !inFence };
  });
}

function matchedFence(trimmed: string, fenceChar: string): boolean {
  return new RegExp(`^${fenceChar === "`" ? "`" : "~"}{3,}\\s*$`).test(trimmed);
}

export async function checkFeatureSkillTree(
  root: string = REPO_ROOT,
): Promise<SkillTreeReport> {
  const repo = resolve(root);
  const skillDir = join(repo, SKILL_REL);
  const featuresDir = join(repo, FEATURES_REL);
  const issues: SkillTreeIssue[] = [];

  // 1. Skill + thin AGENTS.md entry.
  const skillPath = join(skillDir, "SKILL.md");
  if (!(await exists(skillPath))) {
    issues.push(
      issue(
        "SKILL-MISSING",
        `${SKILL_REL}/SKILL.md`,
        `Skill entry ${SKILL_REL}/SKILL.md does not exist.`,
        `Create ${SKILL_REL}/SKILL.md with frontmatter name: ${SKILL_NAME}.`,
      ),
    );
  } else {
    const skillText = await Deno.readTextFile(skillPath);
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillText);
    if (
      !frontmatter ||
      !new RegExp(`^name:\\s*${SKILL_NAME}\\s*$`, "m").test(frontmatter[1])
    ) {
      issues.push(
        issue(
          "SKILL-FRONTMATTER",
          `${SKILL_REL}/SKILL.md`,
          `SKILL.md frontmatter must declare \`name: ${SKILL_NAME}\`.`,
          `Add YAML frontmatter with name: ${SKILL_NAME} and a description.`,
        ),
      );
    }
  }

  const agentsPath = join(repo, "AGENTS.md");
  if (!(await exists(agentsPath))) {
    issues.push(
      issue(
        "AGENTS-ENTRY-MISSING",
        "AGENTS.md",
        "AGENTS.md is missing, so the verification skill has no thin entry.",
        `Add a short pointer to ${SKILL_REL}/SKILL.md under Verification Entry Points.`,
      ),
    );
  } else {
    const agents = await Deno.readTextFile(agentsPath);
    if (!agents.includes(`${SKILL_REL}/SKILL.md`)) {
      issues.push(
        issue(
          "AGENTS-ENTRY-MISSING",
          "AGENTS.md",
          `AGENTS.md does not point to ${SKILL_REL}/SKILL.md.`,
          `Add a thin entry under Verification Entry Points linking ${SKILL_REL}/SKILL.md.`,
        ),
      );
    }
  }

  // 2. Index + leaf file discovery.
  const readmePath = join(featuresDir, "README.md");
  if (!(await exists(readmePath))) {
    issues.push(
      issue(
        "README-MISSING",
        `${FEATURES_REL}/README.md`,
        "Feature map README.md is missing.",
        "Create the index with one bullet link per feature leaf.",
      ),
    );
    return { ok: false, root: repo, leaves: [], journeys: null, issues };
  }

  const readmeText = await Deno.readTextFile(readmePath);
  const indexed: string[] = [];
  for (const { raw, visible } of scanLines(readmeText)) {
    if (!visible) continue;
    const linkRe = /\[[^\]]+\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g;
    let match: RegExpExecArray | null;
    while ((match = linkRe.exec(raw))) {
      const target = match[1].replace(/^\.\//, "");
      if (target === "README.md") continue;
      indexed.push(target);
    }
  }

  let entries: string[] = [];
  try {
    for await (const entry of Deno.readDir(featuresDir)) {
      if (
        entry.isFile && entry.name.endsWith(".md") && entry.name !== "README.md"
      ) {
        entries.push(entry.name);
      }
    }
  } catch {
    entries = [];
  }
  entries.sort();

  const journeysPresent = entries.includes(JOURNEYS_FILE);
  if (!journeysPresent) {
    issues.push(
      issue(
        "JOURNEYS-MISSING",
        `${FEATURES_REL}/${JOURNEYS_FILE}`,
        "multi-surface-journeys.md is missing.",
        "Add the cross-surface journeys leaf at the end of the feature map.",
      ),
    );
  }

  const seen = new Map<string, number>();
  for (const target of indexed) {
    if (!target.includes("/")) {
      seen.set(target, (seen.get(target) ?? 0) + 1);
    }
  }
  for (const [target, count] of seen) {
    if (target === "README.md") continue;
    if (count > 1) {
      issues.push(
        issue(
          "INDEX-DUPLICATE",
          `${FEATURES_REL}/README.md`,
          `${target} is linked ${count} times in the index.`,
          "Keep exactly one bullet per feature leaf in README.md.",
        ),
      );
    }
    if (!entries.includes(target)) {
      issues.push(
        issue(
          "INDEX-DANGLING",
          `${FEATURES_REL}/README.md`,
          `Index links ${target}, but that file does not exist.`,
          `Create ${FEATURES_REL}/${target} or remove the stale index link.`,
        ),
      );
    }
  }
  for (const entry of entries) {
    if (!seen.has(entry)) {
      issues.push(
        issue(
          "LEAF-NOT-IN-INDEX",
          `${FEATURES_REL}/${entry}`,
          `${entry} exists but is not linked from README.md.`,
          `Add a description bullet for ${entry} to the feature-map README.`,
        ),
      );
    }
  }
  const indexedLeafTargets = new Set(
    indexed.filter((target) => !target.includes("/")),
  );
  const entrySet = new Set(entries);
  if (
    indexedLeafTargets.size !== entrySet.size ||
    [...entrySet].some((entry) => !indexedLeafTargets.has(entry))
  ) {
    issues.push(
      issue(
        "INDEX-NOT-ONE-TO-ONE",
        `${FEATURES_REL}/README.md`,
        `Index has ${indexedLeafTargets.size} unique leaf link(s) for ${entrySet.size} markdown file(s).`,
        "Make README.md index every leaf exactly once with no dangling links.",
      ),
    );
  }

  const localTargets = indexed.filter((target) => !target.includes("/"));
  if (
    journeysPresent &&
    (localTargets.length === 0 || localTargets.at(-1) !== JOURNEYS_FILE)
  ) {
    issues.push(
      issue(
        "JOURNEYS-NOT-LAST",
        `${FEATURES_REL}/README.md`,
        `${JOURNEYS_FILE} must be the final entry in the feature-map index.`,
        "Move the Multi-surface journeys section to the end of README.md.",
      ),
    );
  }

  // 3. Leaf contract: one H1, exact four H2s in order, non-empty sections.
  for (const entry of entries) {
    const rel = `${FEATURES_REL}/${entry}`;
    const text = await Deno.readTextFile(join(featuresDir, entry));
    const lines = scanLines(text);
    const h1s = lines.filter(({ raw, visible }) =>
      visible && /^#\s+\S/.test(raw)
    );
    if (h1s.length !== 1) {
      issues.push(
        issue(
          "LEAF-STRUCTURE",
          rel,
          `${entry} must have exactly one H1 title (found ${h1s.length}).`,
          "Add a single `# Title` line at the top of the leaf.",
        ),
      );
    }
    const h2Sections: Array<{ heading: string; body: string[] }> = [];
    let current: { heading: string; body: string[] } | null = null;
    for (const { raw, visible } of lines) {
      if (visible) {
        const h2 = /^##\s+(.+?)\s*$/.exec(raw);
        if (h2) {
          current = { heading: h2[1], body: [] };
          h2Sections.push(current);
          continue;
        }
        if (/^#\s+/.test(raw) || /^###\s+/.test(raw)) {
          if (current) current.body.push(raw);
          continue;
        }
      }
      if (current) current.body.push(visible ? raw : "");
    }
    if (entry === JOURNEYS_FILE) {
      if (h2Sections.length === 0) {
        issues.push(
          issue(
            "LEAF-H2S",
            rel,
            "multi-surface-journeys.md needs at least one journey H2.",
            "Add `## <Journey name>` sections for cross-surface flows.",
          ),
        );
      }
      continue;
    }
    const headings = h2Sections.map((section) => section.heading);
    if (
      headings.length !== FEATURE_H2S.length ||
      headings.some((heading, index) => heading !== FEATURE_H2S[index])
    ) {
      issues.push(
        issue(
          "LEAF-H2S",
          rel,
          `${entry} must have exactly these H2s in order: ${
            FEATURE_H2S.map((h) => `\`${h}\``).join(", ")
          }; found ${
            headings.length
              ? headings.map((h) => `\`${h}\``).join(", ")
              : "none"
          }.`,
          "Use the four-H2 entry contract from references/features/README.md.",
        ),
      );
      continue;
    }
    for (const section of h2Sections) {
      const hasContent = section.body.some((line) => line.trim().length > 0);
      if (!hasContent) {
        issues.push(
          issue(
            "LEAF-EMPTY-SECTION",
            rel,
            `${entry} section "${section.heading}" has an empty body.`,
            "Describe the behavior/commands/gotchas for every H2 section.",
          ),
        );
      }
    }
  }

  return {
    ok: issues.length === 0,
    root: repo,
    leaves: entries.filter((entry) => entry !== JOURNEYS_FILE),
    journeys: journeysPresent ? JOURNEYS_FILE : null,
    issues,
  };
}

export function formatSkillTreeReport(report: SkillTreeReport): string {
  const lines: string[] = [];
  if (report.ok) {
    lines.push(
      `Feature map tree: OK — ${report.leaves.length} leaves + ${
        report.journeys ?? "no journeys"
      } indexed 1-to-1; 4-H2 contract satisfied; AGENTS.md entry present.`,
    );
  } else {
    lines.push(
      `Feature map tree: FAIL — ${report.issues.length} issue(s) in ${FEATURES_REL}`,
    );
    for (const problem of report.issues) {
      lines.push(`  [${problem.code}] ${problem.file}: ${problem.message}`);
      lines.push(`    Fix: ${problem.fix}`);
    }
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  let root = REPO_ROOT;
  let json = false;
  for (const arg of Deno.args) {
    if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: deno task verify:features [--json]\nChecks ${SKILL_REL} Feature Map tree structure (README index vs leaf files, 4 H2s, AGENTS.md entry).`,
      );
      return;
    } else if (arg.startsWith("--root=")) {
      root = resolve(arg.slice("--root=".length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  const report = await checkFeatureSkillTree(root);
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatSkillTreeReport(report));
  if (!report.ok) Deno.exit(1);
}

if (import.meta.main) await main();
