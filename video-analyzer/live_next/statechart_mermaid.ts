/**
 * Print the live battle statechart as a Mermaid summary for review.
 *
 *   deno task statechart            # semantic summary + invariant catalogue
 *   deno task statechart -- --hmm   # also list the strongest HMM edges
 *   deno task statechart -- --out docs/live-next-statechart.md
 *
 * The semantic summary in `statechart.ts` is what reviewers should read; the
 * HMM table is a learned implementation detail.  Keeping both in one artifact
 * makes a transition mismatch obvious without opening `temporal.ts`.
 */

import { join } from "node:path";
import { HMMParams, STATES } from "./temporal.ts";
import { INVARIANTS, renderMermaid, SEMANTIC_EDGES } from "./statechart.ts";

const HERE = import.meta.dirname ?? ".";
type Args = {
  hmm: boolean;
  out?: string;
  minWeight: number;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { hmm: false, minWeight: 0.01 };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    switch (key) {
      case "--hmm":
        args.hmm = true;
        break;
      case "--out":
        if (!value) throw new Error("--out expects a path");
        args.out = value;
        i++;
        break;
      case "--min-weight":
        if (!value) throw new Error("--min-weight expects a number");
        args.minWeight = Number(value);
        i++;
        break;
      case "--help":
      case "-h":
        console.log(
          "usage: statechart_mermaid.ts [--hmm] [--out <path>] [--min-weight 0.01]",
        );
        Deno.exit(0);
        break;
      default:
        throw new Error(`unknown option: ${key}`);
    }
  }
  return args;
}

/** Strongest learned edges, one line per from-state. */
function hmmEdgeSummary(
  params: HMMParams,
  minWeight: number,
): string[] {
  const lines: string[] = [
    "| from | strongest transitions (probability) |",
    "| ---- | ----------------------------------- |",
  ];
  for (let from = 0; from < params.states.length; from++) {
    const row = params.trans[from] ?? [];
    const edges = row
      .map((weight, to) => ({ to, weight }))
      .filter((edge) => edge.weight >= minWeight)
      .sort((a, b) => b.weight - a.weight)
      .map((edge) =>
        `\`${params.states[from]}→${params.states[edge.to]}\` ${
          edge.weight.toFixed(3)
        }`
      );
    lines.push(`| \`${params.states[from]}\` | ${edges.join("<br>")} |`);
  }
  return lines;
}

const args = parseArgs(Deno.args);
const lines: string[] = [
  "# Live battle statechart",
  "",
  "Generated from `video-analyzer/live_next/statechart.ts` and the HMM table.",
  "The semantic edges are the reviewable contract; the learned table is the",
  "implementation detail.",
  "",
  "```mermaid",
  renderMermaid(),
  "```",
  "",
  "## Invariants",
  "",
  "| id | states | rule |",
  "| -- | ------ | ---- |",
  ...INVARIANTS.map((inv) =>
    `| \`${inv.id}\` | ${
      inv.states.map((s) => `\`${s}\``).join(", ")
    } | ${inv.rule} |`
  ),
  "",
  "## Semantic edges",
  "",
  "| from | to | trigger |",
  "| ---- | -- | ------- |",
  ...SEMANTIC_EDGES.map((edge) =>
    `| \`${edge.from}\` | \`${edge.to}\` | ${edge.label} |`
  ),
];

const unknown = SEMANTIC_EDGES.flatMap((edge) => [edge.from, edge.to])
  .filter((state) => !STATES.includes(state));
if (unknown.length) {
  throw new Error(
    `statechart references unknown states: ${[...new Set(unknown)].join(", ")}`,
  );
}

if (args.hmm) {
  const hmmPath = join(HERE, "..", "temporal", "models", "hmm.json");
  const params = await HMMParams.load(hmmPath);
  lines.push("", "## Learned HMM edges", "");
  lines.push(...hmmEdgeSummary(params, args.minWeight));
}

lines.push("");
const text = lines.join("\n");
if (args.out) {
  await Deno.writeTextFile(args.out, text);
  console.log(`wrote ${args.out} (${STATES.length} states)`);
} else {
  console.log(text);
}
