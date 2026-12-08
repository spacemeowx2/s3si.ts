/**
 * Turn match diffs into correction samples for the review / training loop.
 *
 * The confidence split is deliberately conservative:
 *
 * - `auto` covers agreement and *fills*. A fill writes a value the local
 *   pipeline never produced, so nothing is contradicted.
 * - `needs_review` covers every replacement and every field of an ambiguous
 *   pairing. Nintendo's numbers are authoritative, but silently overwriting a
 *   model's label is how a bad pairing or a UI-language trap becomes training
 *   data, so a human sees it first.
 */

import type {
  CorrectionAction,
  CorrectionConfidence,
  CorrectionSample,
  MatchDiff,
} from "./types.ts";

function makeId(diff: MatchDiff, field: string, action: CorrectionAction) {
  return `${diff.match_id}:${field}:${action}`;
}

export function correctionsFromDiff(
  diff: MatchDiff,
  now: Date = new Date(),
): CorrectionSample[] {
  const created = now.toISOString();
  const samples: CorrectionSample[] = [];
  // A pairing that only matched metadata (rule, map) was never checked against
  // a measured count, so its fills are review material, not auto data.
  const verified = diff.fields.some((field) =>
    field.field.startsWith("self.") &&
    (field.status === "match" || field.status === "mismatch")
  );
  const unaligned = diff.verdict === "ambiguous" ||
    diff.verdict === "unaligned" || !verified;

  for (const field of diff.fields) {
    if (field.status === "truth_missing") continue;
    // A "fill" with no truth value would teach the reviewer nothing and pollute
    // the sample set with an empty correction.
    if (field.status === "local_missing" && field.truth == null) continue;

    let action: CorrectionAction | null = null;
    let confidence: CorrectionConfidence = "needs_review";
    let reason = "";

    if (field.status === "match") {
      action = "confirm";
      confidence = "auto";
      reason = "local agrees with the truth";
    } else if (field.status === "local_missing") {
      action = "fill";
      confidence = unaligned ? "needs_review" : "auto";
      reason = unaligned
        ? "value only the truth has, but the pairing is not certain"
        : "value only the truth has; nothing local is overwritten";
    } else {
      action = "replace";
      confidence = "needs_review";
      reason = field.delta != null
        ? `local is off by ${field.delta > 0 ? "+" : ""}${field.delta}`
        : "local and truth disagree";
    }

    // A confirmed field in an ambiguous match proves nothing.
    if (unaligned && action === "confirm") continue;

    samples.push({
      sample_id: makeId(diff, field.field, action),
      match_id: diff.match_id,
      truth_battle_id: diff.truth_battle_id,
      truth_source: diff.truth_source,
      field: field.field,
      local: field.local,
      truth: field.truth,
      action,
      confidence,
      reason,
      verdict: diff.verdict,
      created_at: created,
    });
  }

  return samples;
}

export function correctionsFromDiffs(
  diffs: MatchDiff[],
  now: Date = new Date(),
): CorrectionSample[] {
  return diffs.flatMap((diff) => correctionsFromDiff(diff, now));
}

/** Stable JSONL: one sample per line, sorted by match then field. */
export function correctionsToJsonl(samples: CorrectionSample[]): string {
  return samples
    .slice()
    .sort((a, b) =>
      a.match_id === b.match_id
        ? a.field.localeCompare(b.field)
        : a.match_id.localeCompare(b.match_id)
    )
    .map((sample) => JSON.stringify(sample))
    .join("\n") + (samples.length > 0 ? "\n" : "");
}
