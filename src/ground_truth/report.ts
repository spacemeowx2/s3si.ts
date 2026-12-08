/**
 * Aggregate diffs and render the human report.
 *
 * Every accuracy below is computed only from pairs where both sides had the
 * value. Coverage is printed next to it so a 100% on two fields cannot be
 * mistaken for a 100% on the whole battle.
 */

import type {
  CorrectionSample,
  DiffSummary,
  EventDiff,
  FieldDiff,
  MatchDiff,
} from "./types.ts";

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function mean(values: number[]): number | null {
  return values.length === 0
    ? null
    : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function summarize(
  diffs: MatchDiff[],
  corrections: CorrectionSample[],
): DiffSummary {
  const comparedFields = new Map<string, FieldDiff[]>();
  for (const diff of diffs) {
    for (const field of diff.fields) {
      if (field.status !== "match" && field.status !== "mismatch") continue;
      const list = comparedFields.get(field.field) ?? [];
      list.push(field);
      comparedFields.set(field.field, list);
    }
  }

  const fields: DiffSummary["fields"] = [];
  for (const [field, list] of comparedFields) {
    const matched = list.filter((entry) => entry.status === "match").length;
    const deltas = list
      .map((entry) => entry.delta)
      .filter((delta): delta is number => delta != null);
    fields.push({
      field,
      compared: list.length,
      matched,
      accuracy: ratio(matched, list.length),
      mean_abs_delta: deltas.length === 0 ? null : mean(deltas.map(Math.abs)),
    });
  }
  fields.sort((a, b) => a.field.localeCompare(b.field));

  const eventsByKind = new Map<EventDiff["kind"], EventDiff[]>();
  for (const diff of diffs) {
    for (const event of diff.events) {
      const list = eventsByKind.get(event.kind) ?? [];
      list.push(event);
      eventsByKind.set(event.kind, list);
    }
  }
  const events: DiffSummary["events"] = [];
  for (const [kind, list] of eventsByKind) {
    // Micro-average: a producer that emits no events must not dilute the
    // precision of one that does.
    const matched = list.reduce((sum, event) => sum + event.matched, 0);
    const localCount = list.reduce((sum, event) => sum + event.local_count, 0);
    const truthCount = list.reduce((sum, event) => sum + event.truth_count, 0);
    const deltas = list
      .map((event) => event.mean_abs_delta_s)
      .filter((value): value is number => value != null);
    events.push({
      kind,
      compared: list.length,
      precision: ratio(matched, localCount),
      recall: ratio(matched, truthCount),
      mean_abs_delta_s: mean(deltas),
    });
  }

  return {
    matches: diffs.length,
    confirmed: diffs.filter((diff) => diff.verdict === "confirmed").length,
    needs_review: diffs.filter((diff) => diff.verdict === "needs_review")
      .length,
    ambiguous: diffs.filter((diff) => diff.verdict === "ambiguous").length,
    unaligned: diffs.filter((diff) => diff.verdict === "unaligned").length,
    fields,
    events,
    corrections: {
      total: corrections.length,
      auto: corrections.filter((sample) => sample.confidence === "auto").length,
      needs_review:
        corrections.filter((sample) => sample.confidence === "needs_review")
          .length,
      fill: corrections.filter((sample) => sample.action === "fill").length,
      replace: corrections.filter((sample) => sample.action === "replace")
        .length,
      confirm: corrections.filter((sample) => sample.action === "confirm")
        .length,
    },
  };
}

function pct(value: number | null): string {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function seconds(value: number | null): string {
  return value == null ? "—" : `${value.toFixed(2)} s`;
}

function cell(value: unknown): string {
  if (value == null) return "—";
  return String(value).replaceAll("|", "\\|");
}

/**
 * SplatNet ids are ~100 chars of base64. The tail is enough to find the
 * stored truth file, and the full id stays in the JSONL diff.
 */
function truthCell(id: string | null): string {
  if (!id) return "—";
  return id.length <= 24 ? cell(id) : `…${cell(id.slice(-12))}`;
}

function fieldValue(diff: MatchDiff, name: string): FieldDiff | undefined {
  return diff.fields.find((field) => field.field === name);
}

function show(diff: MatchDiff, name: string): string {
  const field = fieldValue(diff, name);
  if (!field) return "—";
  if (field.local == null && field.truth == null) return "—";
  if (field.status === "local_missing") return `— (truth ${cell(field.truth)})`;
  if (field.status === "truth_missing") return `${cell(field.local)} (—)`;
  if (field.status === "mismatch") {
    return `**${cell(field.local)}** vs ${cell(field.truth)}`;
  }
  return `= ${cell(field.local)}`;
}

export type ReportInput = {
  diffs: MatchDiff[];
  corrections: CorrectionSample[];
  generated_at: string;
  truth_sources: string[];
  local_sources: string[];
  /** Extra lines shown under "Notes" (offline runs, login requirements). */
  notes?: string[];
};

export function renderReport(input: ReportInput): string {
  const summary = summarize(input.diffs, input.corrections);
  const lines: string[] = [];

  lines.push("# Ground-truth diff report");
  lines.push("");
  lines.push(
    `Generated ${input.generated_at} by \`src/ground_truth\` from ` +
      `${input.local_sources.length} local source(s) and truth ` +
      `${input.truth_sources.join(", ") || "—"}.`,
  );
  lines.push("");
  lines.push(
    "A local value the pipeline never produced is shown as `— (truth x)`: " +
      "that is a gap, not an error. Only a `**local** vs truth` cell is a " +
      "disagreement, and only those ever ask for a human.",
  );

  lines.push("");
  lines.push("## 1. Coverage");
  lines.push("");
  lines.push(`| item | count |`);
  lines.push(`| --- | ---: |`);
  lines.push(`| matches compared | ${summary.matches} |`);
  lines.push(`| confirmed | ${summary.confirmed} |`);
  lines.push(`| needs review | ${summary.needs_review} |`);
  lines.push(`| ambiguous pairing | ${summary.ambiguous} |`);
  lines.push(`| no truth match | ${summary.unaligned} |`);
  lines.push("");

  if (summary.ambiguous > 0) {
    lines.push(
      `> ${summary.ambiguous} local match(es) had two equally good truth ` +
        "candidates. No correction is auto-applied for those.",
    );
    lines.push("");
  }

  lines.push("## 2. Per-match diff");
  lines.push("");
  lines.push(
    "| match | verdict | truth | rule | stage | outcome | D | K+A | SP | paint |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const diff of input.diffs) {
    lines.push(
      `| ${cell(diff.match_id)} | ${diff.verdict} | ${
        truthCell(diff.truth_battle_id)
      } | ` +
        `${show(diff, "rule")} | ${show(diff, "stage")} | ${
          show(diff, "outcome")
        } | ${show(diff, "self.deaths")} | ${
          show(diff, "self.kills_plus_assists")
        } | ` +
        `${show(diff, "self.specials")} | ${show(diff, "self.paint")} |`,
    );
  }
  lines.push("");

  lines.push("## 3. Accuracy per field");
  lines.push("");
  lines.push(
    "| field | compared | matched | accuracy | mean abs delta |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const field of summary.fields) {
    lines.push(
      `| ${field.field} | ${field.compared} | ${field.matched} | ${
        pct(field.accuracy)
      } | ${
        field.mean_abs_delta == null ? "—" : field.mean_abs_delta.toFixed(2)
      } |`,
    );
  }
  lines.push("");

  lines.push("## 4. Event timing");
  lines.push("");
  lines.push("| event | compared | precision | recall | mean abs delta |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const event of summary.events) {
    lines.push(
      `| ${event.kind} | ${event.compared} | ${pct(event.precision)} | ${
        pct(event.recall)
      } | ${seconds(event.mean_abs_delta_s)} |`,
    );
  }
  lines.push("");

  lines.push("## 5. Correction samples");
  lines.push("");
  lines.push(
    `| total | auto | needs review | confirm | fill | replace |`,
  );
  lines.push(`| ---: | ---: | ---: | ---: | ---: | ---: |`);
  lines.push(
    `| ${summary.corrections.total} | ${summary.corrections.auto} | ` +
      `${summary.corrections.needs_review} | ${summary.corrections.confirm} | ` +
      `${summary.corrections.fill} | ${summary.corrections.replace} |`,
  );
  lines.push("");

  const review = input.corrections.filter((sample) =>
    sample.confidence === "needs_review"
  );
  if (review.length > 0) {
    lines.push("Needs review:");
    lines.push("");
    lines.push("| match | field | local | truth | reason |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const sample of review.slice(0, 50)) {
      lines.push(
        `| ${cell(sample.match_id)} | ${sample.field} | ${
          cell(sample.local)
        } | ` +
          `${cell(sample.truth)} | ${cell(sample.reason)} |`,
      );
    }
    if (review.length > 50) {
      lines.push(`| … | ${review.length - 50} more | | | |`);
    }
    lines.push("");
  }

  const notes = [
    ...(input.notes ?? []),
    ...input.diffs.flatMap((diff) =>
      diff.notes.map((note) => `${diff.match_id}: ${note}`)
    ),
  ];
  if (notes.length > 0) {
    lines.push("## 6. Notes");
    lines.push("");
    for (const note of notes) lines.push(`- ${note}`);
    lines.push("");
  }

  return lines.join("\n");
}
