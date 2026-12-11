/**
 * Field-by-field comparison of one local battle observation with the truth.
 *
 * A comparison never hides a gap: a value the local pipeline does not produce
 * is `local_missing`, a value the truth source does not carry is
 * `truth_missing`, and only two present, different values are a `mismatch`.
 * That distinction is what lets the correction exporter mark a fill as safe
 * (nothing is overwritten) while a replace always needs a human.
 */

import type {
  AlignResult,
  EventDiff,
  FieldDiff,
  LocalObservation,
  MatchDiff,
  MatchVerdict,
  TruthBattle,
} from "./types.ts";

export type DiffOptions = {
  /** One-to-one event matching window, in seconds. */
  event_tolerance_s: number;
  /** A match whose event F1 is below this needs a human. */
  min_event_f1: number;
};

export const DEFAULT_DIFF_OPTIONS: DiffOptions = {
  event_tolerance_s: 3,
  min_event_f1: 0.8,
};

type Value = number | string | boolean | null;

type FieldSpec = {
  field: string;
  kind: "outcome" | "text" | "count";
  local: (local: LocalObservation) => Value;
  truth: (truth: TruthBattle) => Value;
  /** Values shown in the report when the comparison keys are opaque ids. */
  display?: {
    local: (local: LocalObservation) => Value;
    truth: (truth: TruthBattle) => Value;
  };
  /**
   * A second way to agree. Stage and weapon ids come from different
   * namespaces (sendou.ink numbers vs Nintendo's), so equal ids are not the
   * only proof that both sides saw the same map or weapon.
   */
  equivalent?: (local: LocalObservation, truth: TruthBattle) => boolean;
  tolerance?: number;
};

const FIELDS: FieldSpec[] = [
  {
    field: "outcome",
    kind: "outcome",
    local: (local) => local.outcome === "UNKNOWN" ? null : local.outcome,
    truth: (truth) => truth.outcome === "UNKNOWN" ? null : truth.outcome,
  },
  {
    field: "mode",
    kind: "text",
    local: (local) => local.mode,
    truth: (truth) => truth.mode,
  },
  {
    field: "rule",
    kind: "text",
    local: (local) => local.rule,
    truth: (truth) => truth.rule,
  },
  {
    field: "stage",
    kind: "text",
    local: (local) => local.stage_id ?? local.stage,
    truth: (truth) => truth.stage_id ?? truth.stage,
    display: {
      local: (local) => local.stage,
      truth: (truth) => truth.stage,
    },
    equivalent: (local, truth) => sameName(local.stage, truth.stage),
  },
  {
    field: "weapon",
    kind: "text",
    local: (local) => local.weapon_id ?? local.weapon,
    truth: (truth) => truth.weapon_id ?? truth.weapon,
    display: {
      local: (local) => local.weapon ?? local.weapon_id,
      truth: (truth) => truth.weapon ?? truth.weapon_id,
    },
    equivalent: (local, truth) => sameName(local.weapon, truth.weapon),
  },
  {
    field: "self.kills",
    kind: "count",
    local: (local) => local.self?.kills ?? null,
    truth: (truth) => truth.self?.kills ?? null,
    tolerance: 0,
  },
  {
    field: "self.kills_plus_assists",
    kind: "count",
    local: (local) => local.self?.ka ?? null,
    truth: (truth) => truth.self?.ka ?? null,
    tolerance: 0,
  },
  {
    field: "self.deaths",
    kind: "count",
    local: (local) => local.self?.deaths ?? null,
    truth: (truth) => truth.self?.deaths ?? null,
    tolerance: 0,
  },
  {
    field: "self.assists",
    kind: "count",
    local: (local) => local.self?.assists ?? null,
    truth: (truth) => truth.self?.assists ?? null,
    tolerance: 0,
  },
  {
    field: "self.specials",
    kind: "count",
    local: (local) => local.self?.specials ?? null,
    truth: (truth) => truth.self?.specials ?? null,
    tolerance: 0,
  },
  {
    field: "self.paint",
    kind: "count",
    local: (local) => local.self?.paint ?? null,
    truth: (truth) => truth.self?.paint ?? null,
    // The HUD rounds paint to the nearest 10 while the results table does
    // not, so only a same-frame reading can be expected to agree exactly.
    tolerance: 10,
  },
];

function normalizeText(value: Value): Value {
  if (typeof value !== "string") return value;
  const trimmed = value.trim().replace(/\s+/g, " ").toLowerCase();
  return trimmed === "" ? null : trimmed;
}

function sameName(left: string | null, right: string | null): boolean {
  const a = normalizeText(left);
  return a != null && a === normalizeText(right);
}

function compareField(
  spec: FieldSpec,
  local: LocalObservation,
  truth: TruthBattle,
): FieldDiff {
  const leftKey = spec.local(local);
  const rightKey = spec.truth(truth);
  const left = spec.display ? spec.display.local(local) : leftKey;
  const right = spec.display ? spec.display.truth(truth) : rightKey;

  // Neither side carries a value: there is nothing to compare and nothing to
  // fill, so this is a truth gap rather than a local gap that could be filled.
  if (leftKey == null && rightKey == null) {
    return {
      field: spec.field,
      local: null,
      truth: null,
      delta: null,
      status: "truth_missing",
      tolerance: spec.tolerance ?? null,
    };
  }
  if (leftKey == null) {
    return {
      field: spec.field,
      local: null,
      truth: right,
      delta: null,
      status: "local_missing",
      tolerance: spec.tolerance ?? null,
    };
  }
  if (rightKey == null) {
    return {
      field: spec.field,
      local: left,
      truth: null,
      delta: null,
      status: "truth_missing",
      tolerance: spec.tolerance ?? null,
    };
  }

  if (spec.kind === "count") {
    const delta = typeof leftKey === "number" && typeof rightKey === "number"
      ? leftKey - rightKey
      : null;
    const tolerance = spec.tolerance ?? 0;
    return {
      field: spec.field,
      local: left,
      truth: right,
      delta,
      status: delta != null && Math.abs(delta) <= tolerance
        ? "match"
        : "mismatch",
      tolerance,
    };
  }

  const same = spec.kind === "outcome"
    ? leftKey === rightKey
    : normalizeText(leftKey) === normalizeText(rightKey);
  return {
    field: spec.field,
    local: left,
    truth: right,
    delta: null,
    status: same || spec.equivalent?.(local, truth) ? "match" : "mismatch",
    tolerance: null,
  };
}

/**
 * One-to-one greedy matching of two timestamp lists inside `tolerance`.
 * Returns pairs as index pairs so callers can report the deltas.
 */
export function matchTimes(
  local: number[],
  truth: number[],
  tolerance: number,
): {
  pairs: Array<[localIndex: number, truthIndex: number, delta: number]>;
  missed: number[];
  extra: number[];
} {
  const usedLocal = new Set<number>();
  const usedTruth = new Set<number>();
  const candidates: Array<[number, number, number]> = [];

  for (let i = 0; i < local.length; i++) {
    for (let j = 0; j < truth.length; j++) {
      const delta = local[i] - truth[j];
      if (Math.abs(delta) <= tolerance) candidates.push([i, j, delta]);
    }
  }
  candidates.sort((a, b) => Math.abs(a[2]) - Math.abs(b[2]));

  const pairs: Array<[number, number, number]> = [];
  for (const [i, j, delta] of candidates) {
    if (usedLocal.has(i) || usedTruth.has(j)) continue;
    usedLocal.add(i);
    usedTruth.add(j);
    pairs.push([i, j, delta]);
  }

  return {
    pairs: pairs.sort((a, b) => a[0] - b[0]),
    missed: truth.map((_, j) => j).filter((j) => !usedTruth.has(j)),
    extra: local.map((_, i) => i).filter((i) => !usedLocal.has(i)),
  };
}

function eventDiff(
  kind: EventDiff["kind"],
  localTimes: number[],
  truthTimes: number[] | null,
  truthCount: number | null,
  tolerance: number,
): EventDiff | null {
  const truthTotal = truthTimes?.length ?? truthCount;
  if (truthTotal == null) return null;

  if (truthTimes == null || truthTimes.length === 0) {
    const matched = Math.min(localTimes.length, truthTotal);
    const extra = Math.max(0, localTimes.length - truthTotal);
    const missed = Math.max(0, truthTotal - localTimes.length);
    const precision = localTimes.length === 0
      ? null
      : matched / localTimes.length;
    const recall = truthTotal === 0 ? null : matched / truthTotal;
    return {
      kind,
      tolerance_s: tolerance,
      local_count: localTimes.length,
      truth_count: truthTotal,
      matched,
      missed,
      extra,
      precision,
      recall,
      f1: precision != null && recall != null && precision + recall > 0
        ? (2 * precision * recall) / (precision + recall)
        : null,
      mean_abs_delta_s: null,
      mean_signed_delta_s: null,
      max_abs_delta_s: null,
    };
  }

  const { pairs, missed, extra } = matchTimes(
    localTimes,
    truthTimes,
    tolerance,
  );
  const deltas = pairs.map((pair) => pair[2]);
  const abs = deltas.map(Math.abs);
  const precision = localTimes.length === 0
    ? null
    : pairs.length / localTimes.length;
  const recall = truthTimes.length === 0
    ? null
    : pairs.length / truthTimes.length;
  return {
    kind,
    tolerance_s: tolerance,
    local_count: localTimes.length,
    truth_count: truthTimes.length,
    matched: pairs.length,
    missed: missed.length,
    extra: extra.length,
    precision,
    recall,
    f1: precision != null && recall != null && precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : null,
    mean_abs_delta_s: abs.length === 0
      ? null
      : abs.reduce((sum, value) => sum + value, 0) / abs.length,
    mean_signed_delta_s: deltas.length === 0
      ? null
      : deltas.reduce((sum, value) => sum + value, 0) / deltas.length,
    max_abs_delta_s: abs.length === 0 ? null : Math.max(...abs),
  };
}

function decideVerdict(
  alignment: AlignResult,
  fields: FieldDiff[],
  events: EventDiff[],
  options: DiffOptions,
): MatchVerdict {
  if (alignment.status === "ambiguous") return "ambiguous";
  if (alignment.status === "unmatched") return "unaligned";

  const compared = fields.filter((field) =>
    field.status === "match" || field.status === "mismatch"
  );
  if (compared.length === 0) return "needs_review";

  // Rule, map and outcome alone do not prove the pairing: two different
  // battles of the same mode can share them. A count the producer actually
  // measured is the cheapest proof that both sides are the same match.
  const countsCompared = fields.some((field) =>
    field.field.startsWith("self.") &&
    (field.status === "match" || field.status === "mismatch")
  );
  if (!countsCompared) return "needs_review";

  const identity = fields.filter((field) =>
    ["rule", "stage", "outcome"].includes(field.field)
  );
  if (identity.some((field) => field.status === "mismatch")) {
    return "needs_review";
  }

  const countMismatch = fields.some((field) =>
    field.status === "mismatch" &&
    (field.tolerance ?? 0) === 0 &&
    field.delta != null &&
    Math.abs(field.delta) > 1
  );
  if (countMismatch) return "needs_review";

  const badEvent = events.some((event) =>
    event.f1 != null && event.f1 < options.min_event_f1
  );
  if (badEvent) return "needs_review";

  return "confirmed";
}

/** Compare one aligned pair; `alignment` must carry the chosen battle id. */
export function diffMatch(
  local: LocalObservation,
  truth: TruthBattle,
  alignment: AlignResult,
  options: DiffOptions = DEFAULT_DIFF_OPTIONS,
  now: Date = new Date(),
): MatchDiff {
  const fields = FIELDS.map((spec) => compareField(spec, local, truth));
  // Only compare an event kind the producer actually tracks. A scanner export
  // without a self anchor emits no per-slot deaths at all, and that is a
  // missing identity, not "zero deaths".
  const tracksDeaths = local.source === "live_next" || local.self != null;
  const tracksKills = local.source === "live_next" ||
    local.events.kills.length > 0;
  const events = [
    tracksDeaths
      ? eventDiff(
        "death",
        local.events.deaths,
        truth.death_times,
        truth.self?.deaths ?? null,
        options.event_tolerance_s,
      )
      : null,
    tracksKills
      ? eventDiff(
        "kill",
        local.events.kills,
        null,
        truth.self?.kills ?? null,
        options.event_tolerance_s,
      )
      : null,
  ].filter((event): event is EventDiff => event != null);

  const notes: string[] = [];
  if (local.events.specials.length > 0 && truth.self?.specials == null) {
    notes.push("local special count has no truth counterpart");
  }
  if (local.events.special_deaths.length > 0) {
    notes.push(
      `${local.events.special_deaths.length} death(s) with a charged special; ` +
        "Nintendo does not record this, so it is review material only",
    );
  }
  if (alignment.status === "ambiguous") {
    notes.push("alignment is ambiguous; do not apply any correction");
  }
  if (truth.death_times == null && truth.self?.deaths != null) {
    notes.push("truth has no per-death timestamps; only counts are compared");
  }
  const comparable =
    fields.filter((field) =>
      field.status === "match" || field.status === "mismatch"
    ).length;
  if (comparable === 0) {
    notes.push(
      "no field could be compared: this local producer has no value the " +
        "truth is able to check (missing self identity or results table)",
    );
  }
  if (
    fields.some((field) =>
      field.field === "weapon" && field.status === "local_missing"
    )
  ) {
    notes.push(
      "local weapon is unknown; a localized weapon name cannot be compared " +
        "across SplatNet languages",
    );
  }

  return {
    match_id: local.match_id,
    truth_battle_id: alignment.battle_id ?? truth.battle_id,
    truth_source: truth.source,
    verdict: decideVerdict(alignment, fields, events, options),
    alignment,
    fields,
    events,
    notes,
    generated_at: now.toISOString(),
  };
}
