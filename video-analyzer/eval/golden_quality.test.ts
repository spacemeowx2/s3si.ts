import { assert, assertEquals } from "../../dev_deps.ts";
import { scoreClip } from "./release_suite.ts";
import {
  computeQualityMetrics,
  DEFAULT_MIN_EXACT_KAD_RATE,
  evaluateGoldenQuality,
  parseKnownFailures,
  QUALITY_FAILURE_CODES,
  type QualityClip,
} from "./golden_quality.ts";

const truth = { kills: 9, assists: 1, deaths: 5 };
const baselineWrong = {
  ...truth,
  kills: 4,
  deaths: 3,
  assists: 0,
  frames: 100,
  sessions: 1,
  ms: 10,
};
const currentWrong = { ...baselineWrong };

Deno.test("quality metrics keep match detection and exact KAD separate", () => {
  const clips: QualityClip[] = [
    {
      id: "detected-but-wrong",
      role: "validation",
      status: "pass",
      truth,
      current: currentWrong,
    },
    {
      id: "exact",
      role: "full",
      status: "pass",
      truth,
      current: { ...truth, sessions: 1, ms: 10 },
    },
    {
      id: "partial",
      role: "partial",
      status: "pass",
      truth: null,
      current: { ...baselineWrong, sessions: 1 },
    },
    {
      id: "no-session",
      role: "validation",
      status: "fail",
      truth,
      current: { ...truth, sessions: 2, ms: 10 },
    },
  ];
  const metrics = computeQualityMetrics(clips);
  assertEquals(metrics.match_detected, {
    count: 3,
    total: 4,
    rate: 0.75,
  });
  // Partial has no independent full-match truth and is not silently counted
  // as an exact K/A/D pass.
  assertEquals(metrics.exact_kad, {
    count: 2,
    total: 3,
    rate: 2 / 3,
  });
  assertEquals(metrics.clips[0].match_detected, true);
  assertEquals(metrics.clips[0].exact_kad, false);
  assertEquals(metrics.clips[1].match_detected, true);
  assertEquals(metrics.clips[1].exact_kad, true);
  assertEquals(metrics.clips[2].exact_kad, null);
  assertEquals(metrics.clips[3].match_detected, false);
  assertEquals(metrics.clips[3].exact_kad, true);
});

Deno.test("relative parity without an exact match fails as an unregistered failure", () => {
  // The old validation scoreClip check passes because delta == 0.
  assertEquals(
    scoreClip("validation", truth, currentWrong, baselineWrong),
    null,
  );
  // The absolute quality gate must reject the same unchanged failure.
  const result = evaluateGoldenQuality([
    {
      id: "m0643",
      role: "validation",
      status: "pass",
      truth,
      current: currentWrong,
    },
  ]);
  assertEquals(result.pass, false);
  assert(
    result.reasons.some((reason) =>
      reason.includes(QUALITY_FAILURE_CODES.unregisteredExactKad) &&
      reason.includes("m0643")
    ),
  );
  assertEquals(result.metrics.exact_kad, { count: 0, total: 1, rate: 0 });
});

Deno.test("a numbered known-failure allowlist waives only the registered clip", () => {
  const registered = parseKnownFailures({
    schema_version: 1,
    known_failures: [{
      id: "KF-001",
      clip_id: "m0643",
      checks: ["exact_kad"],
      reason: "historical shifted-layout failure",
    }],
  });
  const withAllowlist = evaluateGoldenQuality(
    [{
      id: "m0643",
      role: "validation",
      status: "pass",
      truth,
      current: currentWrong,
    }],
    {
      known_failures: registered,
      // Explicitly lower the floor for this single-clip demonstration.
      min_exact_kad_rate: 0,
    },
  );
  assertEquals(withAllowlist.pass, true);
  assertEquals(withAllowlist.allowlist_used.map((entry) => entry.id), [
    "KF-001",
  ]);

  // Another failing clip is still rejected even when one failure is listed.
  const unregistered = evaluateGoldenQuality(
    [
      {
        id: "m0017",
        role: "validation",
        status: "pass",
        truth,
        current: currentWrong,
      },
      {
        id: "m0018",
        role: "validation",
        status: "pass",
        truth,
        current: { ...truth, sessions: 1 },
      },
    ],
    { known_failures: registered, min_exact_kad_rate: 0 },
  );
  assertEquals(unregistered.pass, false);
  assert(
    unregistered.reasons.some((reason) =>
      reason.includes(QUALITY_FAILURE_CODES.unregisteredExactKad) &&
      reason.includes("m0017")
    ),
  );
});

Deno.test("a version below the absolute floor fails even when failures are allowlisted", () => {
  const registered = parseKnownFailures({
    schema_version: 1,
    known_failures: [
      { id: "KF-001", clip_id: "a", reason: "known one" },
      { id: "KF-002", clip_id: "b", reason: "known two" },
    ],
  });
  const clips: QualityClip[] = ["a", "b", "c", "d"].map((id, index) => ({
    id,
    role: "validation",
    status: "pass",
    truth,
    current: index < 2 ? currentWrong : { ...truth, sessions: 1 },
  }));
  const result = evaluateGoldenQuality(clips, {
    known_failures: registered,
    min_exact_kad_rate: DEFAULT_MIN_EXACT_KAD_RATE,
  });
  assertEquals(result.pass, false);
  // Both failures are registered, so the only blocker is the absolute floor.
  assertEquals(
    result.failures.map((failure) => failure.code),
    [QUALITY_FAILURE_CODES.exactKadFloor],
  );
  assertEquals(result.metrics.exact_kad.rate, 0.5);
});

Deno.test("match detection floor blocks a clip with no single battle session", () => {
  const result = evaluateGoldenQuality([
    {
      id: "two-sessions",
      role: "full",
      status: "pass",
      truth,
      current: { ...truth, sessions: 2, ms: 10 },
    },
  ]);
  assertEquals(result.pass, false);
  assert(
    result.reasons.some((reason) =>
      reason.includes(QUALITY_FAILURE_CODES.unregisteredMatchDetected)
    ),
  );
  assert(
    result.reasons.some((reason) =>
      reason.includes(QUALITY_FAILURE_CODES.matchDetectedFloor)
    ),
  );
});

Deno.test("known-failure allowlist rejects malformed or unnumbered entries", () => {
  for (
    const raw of [
      {},
      { schema_version: 2, known_failures: [] },
      { schema_version: 1 },
      {
        schema_version: 1,
        known_failures: [{ id: "bad", clip_id: "m0643", reason: "x" }],
      },
      {
        schema_version: 1,
        known_failures: [{ id: "KF-001", clip_id: "", reason: "x" }],
      },
      {
        schema_version: 1,
        known_failures: [{ id: "KF-001", clip_id: "m0643", reason: " " }],
      },
      {
        schema_version: 1,
        known_failures: [
          { id: "KF-001", clip_id: "m0643", reason: "x" },
          { id: "KF-001", clip_id: "m0810", reason: "y" },
        ],
      },
      {
        schema_version: 1,
        known_failures: [
          { id: "KF-001", clip_id: "m0643", reason: "x" },
          { id: "KF-002", clip_id: "m0643", reason: "y" },
        ],
      },
      {
        schema_version: 1,
        known_failures: [{
          id: "KF-001",
          clip_id: "m0643",
          reason: "x",
          checks: ["bogus"],
        }],
      },
    ]
  ) {
    let threw = false;
    try {
      parseKnownFailures(raw);
    } catch {
      threw = true;
    }
    assertEquals(threw, true, JSON.stringify(raw));
  }
  let invalidRateThrew = false;
  try {
    evaluateGoldenQuality([], { min_exact_kad_rate: 2 });
  } catch {
    invalidRateThrew = true;
  }
  assertEquals(invalidRateThrew, true);
});
