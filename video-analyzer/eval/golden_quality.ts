/**
 * Absolute-quality gate for the golden clip evaluation.
 *
 * The A/B runner used to ask only "did this version get any worse than the
 * previous version?" (`delta == 0`). That let a historical failure travel
 * across releases forever: the old version was just as wrong as the new one,
 * so the relative comparison stayed green.
 *
 * This module keeps the relative checks where they belong and adds a second,
 * independent question: what is the absolute quality of this candidate?
 *
 * Two metrics are intentionally separate and must never be folded into one
 * vague "accuracy" number:
 *
 *   - `match_detected`: the clip produced exactly one battle session. Getting
 *     one session does not mean the K/A/D counts are right.
 *   - `exact_kad`: the independent truth labels exist and every labelled K, A
 *     and D field matches exactly. The mid-match partial recording has no
 *     observable full-match counts, so it is excluded from this denominator
 *     rather than being counted as a pass.
 *
 * Every failing sample must either be fixed, fall under the absolute floors,
 * or be explicitly registered in `golden_known_failures.json` with a stable
 * numbered id and a reason. An unregistered failure fails the gate even when
 * it is identical to the baseline.
 */
import type { Role } from "./release_suite.ts";

export type KAD = {
  kills: number | null;
  assists: number | null;
  deaths: number | null;
};

export type QualityRole = Role | "unresolved";

export type QualityClip = {
  id: string;
  role?: QualityRole;
  mode?: string;
  language?: string;
  status: string;
  truth: KAD | null;
  current:
    | (KAD & {
      sessions?: number | null;
      ms?: number | null;
      frames?: number | null;
    })
    | null;
};

export type QualityFailureKind = "match_detected" | "exact_kad";

export type KnownFailure = {
  /** Stable numbered id, e.g. `KF-001`. */
  id: string;
  clip_id: string;
  reason: string;
  /** Which absolute checks this entry waives. Default: `["exact_kad"]`. */
  checks: QualityFailureKind[];
};

export type KnownFailureFile = {
  schema_version: 1;
  known_failures: KnownFailure[];
};

export type QualityRate = {
  count: number;
  total: number;
  rate: number | null;
};

export type QualityClipResult = {
  id: string;
  role: QualityRole;
  match_detected: boolean | null;
  exact_kad: boolean | null;
  failures: QualityFailureKind[];
  /** Ids of allowlist entries that covered a failure on this clip. */
  registered_failures: string[];
  unregistered_failures: QualityFailureKind[];
};

export type QualityMetrics = {
  match_detected: QualityRate;
  exact_kad: QualityRate;
  by_role: Partial<
    Record<QualityRole, { match_detected: QualityRate; exact_kad: QualityRate }>
  >;
  clips: QualityClipResult[];
};

export type QualityFailure = {
  code: string;
  check?: QualityFailureKind;
  clip_id?: string;
  message: string;
};

export type QualityGateOptions = {
  min_match_detected_rate?: number;
  min_exact_kad_rate?: number;
  known_failures?: KnownFailure[];
};

export type QualityGateResult = {
  pass: boolean;
  floors: {
    match_detected_rate: number;
    exact_kad_rate: number;
  };
  metrics: QualityMetrics;
  failures: QualityFailure[];
  reasons: string[];
  allowlist_used: KnownFailure[];
};

/** All detected clips should contain exactly one recognized battle. */
export const DEFAULT_MIN_MATCH_DETECTED_RATE = 1;
/**
 * The 12 complete golden clips already require 12/12 exact K/A/D. A global
 * 90% floor leaves room for one registered known failure in the validation
 * holdout while still blocking a version that accumulates historical errors.
 */
export const DEFAULT_MIN_EXACT_KAD_RATE = 0.9;

export const QUALITY_FAILURE_CODES = {
  unregisteredExactKad: "QUALITY-001",
  unregisteredMatchDetected: "QUALITY-002",
  exactKadFloor: "QUALITY-003",
  matchDetectedFloor: "QUALITY-004",
} as const;

const KNOWN_FAILURE_KEYS = new Set(["id", "clip_id", "reason", "checks"]);
const FAILURE_CHECKS = new Set<QualityFailureKind>([
  "match_detected",
  "exact_kad",
]);
const KNOWN_FAILURE_ID = /^KF-\d{3,}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameCount(
  truth: number | null | undefined,
  got: number | null | undefined,
) {
  return got !== null && got !== undefined && truth === got;
}

/** Mirrors `exact()` in golden_gate.ts: unknown truth fields do not fail. */
export function exactKad(truth: KAD | null, got: KAD | null): boolean {
  if (!truth || !got) return false;
  return (truth.kills === null || sameCount(truth.kills, got.kills)) &&
    (truth.assists === null || sameCount(truth.assists, got.assists)) &&
    (truth.deaths === null || sameCount(truth.deaths, got.deaths));
}

function validateRate(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw Error(`${name} must be a finite number in [0, 1]`);
  }
  return value;
}

/** Parse and strictly validate the known-failure allowlist. */
export function parseKnownFailures(raw: unknown): KnownFailure[] {
  if (!isRecord(raw)) {
    throw Error("Known-failure allowlist must be a JSON object");
  }
  if (raw.schema_version !== 1) {
    throw Error("Known-failure allowlist schema_version must be 1");
  }
  const entries = raw.known_failures;
  if (!Array.isArray(entries)) {
    throw Error("Known-failure allowlist must carry a known_failures array");
  }
  const ids = new Set<string>();
  const clipIds = new Set<string>();
  const out: KnownFailure[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      throw Error(`Known-failure entry #${index + 1} must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (!KNOWN_FAILURE_KEYS.has(key)) {
        throw Error(
          `Known-failure entry #${index + 1} has unknown field ${key}`,
        );
      }
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!KNOWN_FAILURE_ID.test(id)) {
      throw Error(
        `Known-failure entry #${index + 1} needs a numbered id like KF-001`,
      );
    }
    const clipId = typeof entry.clip_id === "string"
      ? entry.clip_id.trim()
      : "";
    if (!clipId) {
      throw Error(`Known-failure ${id} is missing clip_id`);
    }
    const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
    if (!reason) {
      throw Error(`Known-failure ${id} is missing a reason`);
    }
    let checks: QualityFailureKind[] = ["exact_kad"];
    if (entry.checks !== undefined) {
      if (!Array.isArray(entry.checks) || entry.checks.length === 0) {
        throw Error(`Known-failure ${id} checks must be a non-empty array`);
      }
      checks = [];
      for (const check of entry.checks) {
        if (
          typeof check !== "string" ||
          !FAILURE_CHECKS.has(check as QualityFailureKind)
        ) {
          throw Error(
            `Known-failure ${id} has invalid check ${JSON.stringify(check)}`,
          );
        }
        if (!checks.includes(check as QualityFailureKind)) {
          checks.push(check as QualityFailureKind);
        }
      }
    }
    if (ids.has(id)) throw Error(`Duplicate known-failure id ${id}`);
    if (clipIds.has(clipId)) {
      throw Error(`Duplicate known-failure clip ${clipId}`);
    }
    ids.add(id);
    clipIds.add(clipId);
    out.push({ id, clip_id: clipId, reason, checks });
  }
  return out;
}

export async function loadKnownFailures(path: string): Promise<KnownFailure[]> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    throw Error(
      `Unable to read known-failure allowlist ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw Error(
      `Known-failure allowlist ${path} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parseKnownFailures(raw);
}

function rate(count: number, total: number): QualityRate {
  return { count, total, rate: total ? count / total : null };
}

function addTo(map: Map<string, QualityRate>, key: string, pass: boolean) {
  const current = map.get(key) ?? { count: 0, total: 0, rate: null };
  current.total++;
  if (pass) current.count++;
  current.rate = current.total ? current.count / current.total : null;
  map.set(key, current);
}

/**
 * Compute the two absolute metrics and collect failures. Every clip with a
 * run is counted in `match_detected`; only clips with independent truth
 * labels are counted in `exact_kad` (the partial clip is intentionally not
 * counted as either exact or inexact).
 */
export function computeQualityMetrics(
  clips: readonly QualityClip[],
  knownFailures: readonly KnownFailure[] = [],
): QualityMetrics {
  const allowlist = new Map<string, KnownFailure[]>();
  for (const entry of knownFailures) {
    const list = allowlist.get(entry.clip_id) ?? [];
    list.push(entry);
    allowlist.set(entry.clip_id, list);
  }

  const match = { count: 0, total: 0 };
  const exactCounter = { count: 0, total: 0 };
  const byRoleMatch = new Map<string, QualityRate>();
  const byRoleExact = new Map<string, QualityRate>();
  const results: QualityClipResult[] = [];

  for (const clip of clips) {
    const role: QualityRole = clip.role ?? "unresolved";
    const current = clip.current;
    const matchDetected = current ? current.sessions === 1 : null;
    const exactApplicable = role !== "partial" && role !== "unresolved" &&
      clip.truth !== null && current !== null;
    const exact = exactApplicable ? exactKad(clip.truth, current) : null;
    const failures: QualityFailureKind[] = [];
    if (matchDetected === false) failures.push("match_detected");
    if (exact === false) failures.push("exact_kad");

    const registered: string[] = [];
    const unregistered: QualityFailureKind[] = [];
    const entries = allowlist.get(clip.id) ?? [];
    for (const failure of failures) {
      const covering = entries.filter((entry) =>
        entry.checks.includes(failure)
      );
      if (covering.length) {
        for (const entry of covering) {
          if (!registered.includes(entry.id)) registered.push(entry.id);
        }
      } else {
        unregistered.push(failure);
      }
    }

    if (matchDetected !== null) {
      match.total++;
      if (matchDetected) match.count++;
      addTo(byRoleMatch, role, matchDetected);
    }
    if (exact !== null) {
      exactCounter.total++;
      if (exact) exactCounter.count++;
      addTo(byRoleExact, role, exact);
    }

    results.push({
      id: clip.id,
      role,
      match_detected: matchDetected,
      exact_kad: exact,
      failures,
      registered_failures: registered,
      unregistered_failures: unregistered,
    });
  }

  const byRole: QualityMetrics["by_role"] = {};
  for (const role of new Set([...byRoleMatch.keys(), ...byRoleExact.keys()])) {
    byRole[role as QualityRole] = {
      match_detected: byRoleMatch.get(role) ?? rate(0, 0),
      exact_kad: byRoleExact.get(role) ?? rate(0, 0),
    };
  }

  return {
    match_detected: rate(match.count, match.total),
    exact_kad: rate(exactCounter.count, exactCounter.total),
    by_role: byRole,
    clips: results,
  };
}

/** Evaluate the absolute quality gate (registered failures + numeric floors). */
export function evaluateGoldenQuality(
  clips: readonly QualityClip[],
  opts: QualityGateOptions = {},
): QualityGateResult {
  const minMatch = validateRate(
    "min_match_detected_rate",
    opts.min_match_detected_rate ?? DEFAULT_MIN_MATCH_DETECTED_RATE,
  );
  const minExact = validateRate(
    "min_exact_kad_rate",
    opts.min_exact_kad_rate ?? DEFAULT_MIN_EXACT_KAD_RATE,
  );
  const knownFailures = opts.known_failures ?? [];
  const metrics = computeQualityMetrics(clips, knownFailures);
  const failures: QualityFailure[] = [];
  const reasons: string[] = [];

  for (const clip of metrics.clips) {
    for (const check of clip.unregistered_failures) {
      const code = check === "exact_kad"
        ? QUALITY_FAILURE_CODES.unregisteredExactKad
        : QUALITY_FAILURE_CODES.unregisteredMatchDetected;
      const message = check === "exact_kad"
        ? `${code} clip ${clip.id}: exact K/A/D mismatch is not registered in the known-failure allowlist`
        : `${code} clip ${clip.id}: no single battle session was detected and it is not registered in the known-failure allowlist`;
      failures.push({ code, check, clip_id: clip.id, message });
      reasons.push(message);
    }
  }

  if (
    metrics.match_detected.total > 0 &&
    (metrics.match_detected.rate ?? 0) < minMatch
  ) {
    const message =
      `${QUALITY_FAILURE_CODES.matchDetectedFloor} match_detected_rate ${
        (metrics.match_detected.rate ?? 0).toFixed(4)
      } (${metrics.match_detected.count}/${metrics.match_detected.total}) is below absolute floor ${
        minMatch.toFixed(4)
      }`;
    failures.push({
      code: QUALITY_FAILURE_CODES.matchDetectedFloor,
      check: "match_detected",
      message,
    });
    reasons.push(message);
  }
  if (
    metrics.exact_kad.total > 0 &&
    (metrics.exact_kad.rate ?? 0) < minExact
  ) {
    const message = `${QUALITY_FAILURE_CODES.exactKadFloor} exact_kad_rate ${
      (metrics.exact_kad.rate ?? 0).toFixed(4)
    } (${metrics.exact_kad.count}/${metrics.exact_kad.total}) is below absolute floor ${
      minExact.toFixed(4)
    }`;
    failures.push({
      code: QUALITY_FAILURE_CODES.exactKadFloor,
      check: "exact_kad",
      message,
    });
    reasons.push(message);
  }

  const usedIds = new Set(
    metrics.clips.flatMap((clip) => clip.registered_failures),
  );
  const allowlistUsed = knownFailures.filter((entry) => usedIds.has(entry.id));

  return {
    pass: failures.length === 0,
    floors: {
      match_detected_rate: minMatch,
      exact_kad_rate: minExact,
    },
    metrics,
    failures,
    reasons,
    allowlist_used: allowlistUsed,
  };
}
