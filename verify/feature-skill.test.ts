import { assertEquals } from "../dev_deps.ts";
import { join, resolve } from "node:path";
import {
  checkFeatureSkillTree,
  FEATURE_H2S,
  SKILL_REL,
} from "./feature-skill.ts";

const REPO_ROOT = resolve(import.meta.dirname ?? ".", "..");

function validLeaf(name: string, extra = ""): string {
  return `# ${name}

Short description.

## ${FEATURE_H2S[0]}

- a sub-feature

## ${FEATURE_H2S[1]}

Open the app.

## ${FEATURE_H2S[2]}

\`deno task verify:fast\`
${extra}

## ${FEATURE_H2S[3]}

- a gotcha
`;
}

const VALID_README = `# Feature map

## Alpha

- [alpha](alpha.md): Alpha feature.

## Multi-surface journeys

- [multi-surface-journeys](multi-surface-journeys.md): Journeys.
`;

async function withTree(
  files: Record<string, string>,
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "s3si-skill-tree-" });
  try {
    await Deno.mkdir(
      join(root, ".agents", "skills", "verify-s3si", "references", "features"),
      {
        recursive: true,
      },
    );
    await Deno.writeTextFile(
      join(root, ".agents", "skills", "verify-s3si", "SKILL.md"),
      `---\nname: verify-s3si\ndescription: test\n---\n\n# Verify\n`,
    );
    await Deno.writeTextFile(
      join(root, "AGENTS.md"),
      files["AGENTS.md"] ?? `- Skill: \`${SKILL_REL}/SKILL.md\`\n`,
    );
    const defaults: Record<string, string> = {
      "references/features/README.md": VALID_README,
      "references/features/alpha.md": validLeaf("Alpha"),
      "references/features/multi-surface-journeys.md":
        "# Journeys\n\n## Flow\n\nDo both.\n",
      ...files,
    };
    for (const [rel, content] of Object.entries(defaults)) {
      if (rel === "AGENTS.md" || content === null || content === undefined) {
        continue;
      }
      const path = join(root, ".agents", "skills", "verify-s3si", rel);
      await Deno.mkdir(resolve(path, ".."), { recursive: true });
      await Deno.writeTextFile(path, content);
    }
    await fn(root);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
}

Deno.test("feature skill tree: valid fixture and the real repository pass", async () => {
  await withTree({}, async (root) => {
    const report = await checkFeatureSkillTree(root);
    assertEquals(report.ok, true, JSON.stringify(report.issues));
    assertEquals(report.leaves, ["alpha.md"]);
    assertEquals(report.journeys, "multi-surface-journeys.md");
  });
  const real = await checkFeatureSkillTree(REPO_ROOT);
  assertEquals(real.ok, true, JSON.stringify(real.issues, null, 2));
  assertEquals(real.leaves.includes("multi-surface-journeys.md"), false);
  assertEquals(real.journeys, "multi-surface-journeys.md");
  assertEquals(
    real.leaves.every((leaf) => leaf.endsWith(".md")),
    true,
  );
});

Deno.test("feature skill tree: missing index entry and dangling link fail", async () => {
  await withTree(
    {
      "references/features/README.md": VALID_README.replace(
        "alpha.md",
        "ghost.md",
      ),
    },
    async (root) => {
      const report = await checkFeatureSkillTree(root);
      assertEquals(report.ok, false);
      const codes = report.issues.map((i) => i.code);
      assertEquals(codes.includes("INDEX-DANGLING"), true);
      assertEquals(codes.includes("LEAF-NOT-IN-INDEX"), true);
      assertEquals(codes.includes("INDEX-NOT-ONE-TO-ONE"), true);
    },
  );
  await withTree(
    {
      "references/features/README.md": `# Map

## Alpha

- [alpha](alpha.md): A.
- [alpha again](alpha.md): A.
- [multi-surface-journeys](multi-surface-journeys.md): J.
`,
    },
    async (root) => {
      const report = await checkFeatureSkillTree(root);
      assertEquals(
        report.issues.some((i) => i.code === "INDEX-DUPLICATE"),
        true,
      );
    },
  );
});

Deno.test("feature skill tree: four H2s, order and non-empty bodies are enforced", async () => {
  await withTree(
    {
      "references/features/alpha.md": validLeaf("Alpha").replace(
        `## ${FEATURE_H2S[3]}`,
        "## Gotchas Renamed",
      ),
    },
    async (root) => {
      const report = await checkFeatureSkillTree(root);
      assertEquals(report.ok, false);
      assertEquals(
        report.issues.some((i) => i.code === "LEAF-H2S"),
        true,
      );
    },
  );
  await withTree(
    {
      "references/features/alpha.md": validLeaf("Alpha").replace(
        `- a gotcha`,
        "",
      ),
    },
    async (root) => {
      const report = await checkFeatureSkillTree(root);
      const problem = report.issues.find((i) =>
        i.code === "LEAF-EMPTY-SECTION"
      );
      assertEquals(problem?.message.includes("Gotchas"), true);
    },
  );
});

Deno.test("feature skill tree: AGENTS.md entry and journeys-last are required", async () => {
  await withTree(
    { "AGENTS.md": "# No entry here\n" },
    async (root) => {
      const report = await checkFeatureSkillTree(root);
      assertEquals(
        report.issues.some((i) => i.code === "AGENTS-ENTRY-MISSING"),
        true,
      );
    },
  );
  await withTree(
    {
      "references/features/README.md": `# Map

## Alpha

- [alpha](alpha.md): A.

## Multi-surface journeys

- [multi-surface-journeys](multi-surface-journeys.md): J.

## Extra

- [alpha2](alpha2.md): A2.
`,
      "references/features/alpha2.md": validLeaf("Alpha2"),
    },
    async (root) => {
      const report = await checkFeatureSkillTree(root);
      assertEquals(
        report.issues.some((i) => i.code === "JOURNEYS-NOT-LAST"),
        true,
      );
    },
  );
});
