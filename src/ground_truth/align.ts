/**
 * Pairing a local recording with the battle Nintendo actually recorded.
 *
 * The only trustworthy anchor is start time: a recording named
 * `2026-11-29_07-04-37` is a local clock value, so the caller converts it to
 * UTC before it gets here. Rule, stage and weapon are supporting evidence
 * because they are cheap to compare and, unlike time, survive a two-hour
 * timezone mistake in either direction.
 *
 * Nothing is forced. When two battles score the same, or when no battle has
 * enough evidence, the result is `ambiguous` / `unmatched` and the pipeline
 * reports it instead of inventing a pairing.
 */

import type {
  AlignCandidateScore,
  AlignResult,
  LocalObservation,
  TruthBattle,
} from "./types.ts";

export type AlignOptions = {
  /** Largest accepted |local start - truth start| in seconds. */
  window_s: number;
  /** Reject a candidate when both times are known and further apart. */
  hard_window_s: number;
  /** A tie within this many points is reported as ambiguous. */
  ambiguity_margin: number;
};

export const DEFAULT_ALIGN_OPTIONS: AlignOptions = {
  window_s: 900,
  hard_window_s: 6 * 3600,
  ambiguity_margin: 0,
};

function normalize(value: string | null): string | null {
  if (value == null) return null;
  const trimmed = value.trim().toLowerCase().replace(/\s+/g, " ");
  return trimmed === "" ? null : trimmed;
}

function secondsBetween(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const left = Date.parse(a);
  const right = Date.parse(b);
  if (Number.isNaN(left) || Number.isNaN(right)) return null;
  return Math.abs(left - right) / 1000;
}

/** Rule ids that both sources spell the same way; a mismatch then means a
 * different battle, while a localized/OCR value can never disprove one. */
const CANONICAL_RULES = new Set([
  "turf_war",
  "area",
  "loft",
  "goal",
  "clam",
  "tri_color",
]);

/** Score one local observation against one truth record. */
export function scoreCandidate(
  local: Pick<
    LocalObservation,
    "started_at" | "rule" | "stage" | "stage_id" | "weapon" | "weapon_id"
  >,
  truth: Pick<
    TruthBattle,
    | "battle_id"
    | "played_at"
    | "rule"
    | "stage"
    | "stage_id"
    | "weapon"
    | "weapon_id"
  >,
  options: AlignOptions = DEFAULT_ALIGN_OPTIONS,
): AlignCandidateScore | null {
  const reasons: string[] = [];
  let score = 0;

  const seconds = secondsBetween(local.started_at, truth.played_at);
  if (seconds != null && seconds > options.hard_window_s) return null;
  if (seconds != null) {
    if (seconds <= 120) {
      score += 4;
      reasons.push(`start within ${Math.round(seconds)}s`);
    } else if (seconds <= options.window_s) {
      score += 3;
      reasons.push(`start within ${Math.round(seconds)}s`);
    } else {
      reasons.push(`start ${Math.round(seconds)}s away`);
    }
  }

  const localRule = normalize(local.rule);
  const truthRule = normalize(truth.rule);
  if (localRule && truthRule) {
    if (localRule === truthRule) {
      score += 2;
      reasons.push(`rule ${localRule}`);
    } else if (
      CANONICAL_RULES.has(localRule) && CANONICAL_RULES.has(truthRule)
    ) {
      score -= 2;
      reasons.push(`rule ${localRule} != ${truthRule}`);
    }
  }

  // Stage and weapon only ever add evidence: the local side may be a
  // different UI language or a misread label, and that must not disqualify a
  // pairing that the clock already supports.
  const stageMatch = keyOf(local.stage_id, local.stage) != null &&
    keyOf(local.stage_id, local.stage) === keyOf(truth.stage_id, truth.stage);
  if (stageMatch) {
    score += 2;
    reasons.push(`stage ${local.stage ?? local.stage_id}`);
  }

  const weaponMatch = keyOf(local.weapon_id, local.weapon) != null &&
    keyOf(local.weapon_id, local.weapon) ===
      keyOf(truth.weapon_id, truth.weapon);
  if (weaponMatch) {
    score += 1;
    reasons.push(`weapon ${local.weapon ?? local.weapon_id}`);
  }

  return { battle_id: truth.battle_id, score, reasons, seconds };
}

/** Prefer the language-independent id, then a normalized display name. */
export function keyOf(id: string | null, name: string | null): string | null {
  if (id) return `id:${id.trim()}`;
  const normalized = normalize(name);
  return normalized == null ? null : `name:${normalized}`;
}

/**
 * Choose the truth record for one local match.
 *
 * `min_score` guards the no-time case: without a start time the other signals
 * have to agree on their own, which needs at least rule + weapon or rule +
 * stage.
 */
export function alignLocalMatch(
  local: LocalObservation,
  truths: TruthBattle[],
  options: AlignOptions = DEFAULT_ALIGN_OPTIONS,
  minScore = 3,
): AlignResult {
  // A truth record that already carries this recording's id (eval truth, or a
  // truth file named after the recording) is authoritative; no scoring needed.
  // The pipeline may qualify a producer suffix (`id@scanner-labels`) to keep
  // two observations of one recording apart, so compare the base id too.
  const baseId = local.match_id.replace(/@[A-Za-z0-9_-]+$/, "");
  const explicit = truths.find((truth) =>
    truth.battle_id === local.match_id || truth.battle_id === baseId
  );
  if (explicit) {
    return {
      status: "matched",
      battle_id: explicit.battle_id,
      score: 99,
      seconds: null,
      reasons: ["explicit match id"],
      candidates: [{
        battle_id: explicit.battle_id,
        score: 99,
        reasons: ["explicit match id"],
        seconds: null,
      }],
    };
  }

  const scored = truths
    .map((truth) => scoreCandidate(local, truth, options))
    .filter((candidate): candidate is AlignCandidateScore =>
      candidate != null && candidate.score >= minScore
    )
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    const reasons: string[] = ["no battle matched"];
    if (local.started_at == null) reasons.push("no local start time");
    return {
      status: "unmatched",
      battle_id: null,
      score: 0,
      seconds: null,
      reasons,
      candidates: [],
    };
  }

  const best = scored[0];
  const runnerUp = scored[1];
  if (
    runnerUp != null &&
    best.score - runnerUp.score <= options.ambiguity_margin
  ) {
    return {
      status: "ambiguous",
      battle_id: null,
      score: best.score,
      seconds: best.seconds,
      reasons: [`two battles scored ${best.score}`, ...best.reasons],
      candidates: scored.slice(0, 3),
    };
  }

  return {
    status: "matched",
    battle_id: best.battle_id,
    score: best.score,
    seconds: best.seconds,
    reasons: best.reasons,
    candidates: scored.slice(0, 3),
  };
}
