import { assert, assertEquals } from "../../dev_deps.ts";
import { BattleClockEstimator } from "./battle_clock.ts";

function assertClose(actual: number, expected: number, eps = 1e-6): void {
  assert(
    Math.abs(actual - expected) <= eps,
    `expected ${actual} to be within ${eps} of ${expected}`,
  );
}

function sample(t: number, seconds: number | null, confidence = 0.99) {
  return { t, seconds, confidence };
}

Deno.test("M4 intro OCR outlier (300 -> 54 -> 299 -> 298 -> 297) does not poison battle_t", () => {
  const clock = new BattleClockEstimator();
  const session = { start: 596.5 };

  // Intro timer reads 300 (5:00), then OCR misreads 54 over 597.9..598.7 s.
  clock.update(597.5, sample(597.5, 300), true, session.start);
  assertEquals(clock.duration, 300);
  assertEquals(clock.battleTime(597.5, session, true), 0);

  clock.update(597.9, sample(597.9, 54), true, session.start);
  assertEquals(clock.zeroT, null);
  assertEquals(clock.battleTime(597.9, session, true), 0);

  clock.update(598.3, sample(598.3, 54), true, session.start);
  clock.update(598.7, sample(598.7, 54), true, session.start);
  assertEquals(clock.zeroT, null);
  assertEquals(clock.battleTime(598.7, session, true), 0);

  // Real countdown resumes: 299 -> 298 -> 297.
  clock.update(599.1, sample(599.1, 299), true, session.start);
  assertClose(clock.battleTime(599.1, session, true), 1.0, 1e-6);

  clock.update(600.1, sample(600.1, 298), true, session.start);
  assertClose(clock.battleTime(600.1, session, true), 2.0, 1e-6);

  clock.update(601.1, sample(601.1, 297), true, session.start);
  assertClose(clock.battleTime(601.1, session, true), 3.0, 1e-6);
  assertClose(clock.zeroT!, 598.1, 1e-6);
  assertEquals(clock.confirmedSamples, 3);

  // Near the end of the 5-minute match, battle_t stays accurate (not +242.9 s).
  assertClose(clock.battleTime(898.1, session, true), 300.0, 1e-6);
});

Deno.test("a single outlier frame between valid ticks recovers immediately on the next valid tick", () => {
  const clock = new BattleClockEstimator();
  const session = { start: 100.0 };

  clock.update(101.0, sample(101.0, 299), true, session.start);
  clock.update(101.5, sample(101.5, 54), true, session.start);
  clock.update(102.0, sample(102.0, 298), true, session.start);
  clock.update(103.0, sample(103.0, 297), true, session.start);

  assertClose(clock.zeroT!, 100.0, 1e-6);
  assertEquals(clock.confirmedSamples, 2);
  assertClose(clock.battleTime(103.0, session, true), 3.0, 1e-6);
});

Deno.test("confirmed rate-consistent ticks override an unconfirmed initial fallback", () => {
  const clock = new BattleClockEstimator();
  const session = { start: 10.0 };

  // First read is a plausible-looking misread (290 => estZero = 0.5, within 15 s
  // of sessionStart), followed by the real 299 -> 298 -> 297 countdown.
  clock.update(10.5, sample(10.5, 290), true, session.start);
  assertClose(clock.zeroT!, 0.5, 1e-6);
  assertEquals(clock.confirmedSamples, 0);

  clock.update(11.5, sample(11.5, 299), true, session.start);
  clock.update(12.5, sample(12.5, 298), true, session.start);
  assertClose(clock.zeroT!, 10.5, 1e-6);
  assertEquals(clock.confirmedSamples, 1);

  clock.update(13.5, sample(13.5, 297), true, session.start);
  assertClose(clock.zeroT!, 10.5, 1e-6);
  assertClose(clock.battleTime(13.5, session, true), 3.0, 1e-6);
});

Deno.test("mid-match start locks in cleanly on the first rate-consistent decrement", () => {
  const clock = new BattleClockEstimator();
  const session = { start: 0.0 };

  // Stream joins at 4:10 remaining (50 s elapsed); unconfirmed fallback waits
  // because estZero (-49.5) is far before sessionStart, then 250 -> 249 confirms.
  clock.update(0.5, sample(0.5, 250), true, session.start);
  assertEquals(clock.zeroT, null);

  clock.update(1.5, sample(1.5, 249), true, session.start);
  assertClose(clock.zeroT!, -49.5, 1e-6);
  assertClose(clock.battleTime(1.5, session, true), 51.0, 1e-6);

  clock.update(2.5, sample(2.5, 248), true, session.start);
  assertClose(clock.battleTime(2.5, session, true), 52.0, 1e-6);
});

Deno.test("an initial high misread does not wedge mid-match estimation", () => {
  const clock = new BattleClockEstimator();
  const session = { start: 0.0 };

  // Misread 300 on the first frame, then real mid-match 210 -> 209 -> 208.
  clock.update(0.0, sample(0.0, 300), true, session.start);
  clock.update(0.5, sample(0.5, 210), true, session.start);
  assertEquals(clock.zeroT, null);

  clock.update(1.5, sample(1.5, 209), true, session.start);
  assertClose(clock.zeroT!, -89.5, 1e-6);
  assertClose(clock.battleTime(1.5, session, true), 91.0, 1e-6);

  clock.update(2.5, sample(2.5, 208), true, session.start);
  assertClose(clock.battleTime(2.5, session, true), 92.0, 1e-6);
});

Deno.test("Turf War (180 s) resists intro outlier and tracks elapsed time", () => {
  const clock = new BattleClockEstimator();
  const session = { start: 50.0 };

  clock.update(51.0, sample(51.0, 180), true, session.start);
  assertEquals(clock.duration, 180);

  clock.update(51.4, sample(51.4, 54), true, session.start);
  assertEquals(clock.zeroT, null);

  clock.update(52.0, sample(52.0, 179), true, session.start);
  clock.update(53.0, sample(53.0, 178), true, session.start);
  assertClose(clock.zeroT!, 51.0, 1e-6);
  assertClose(clock.battleTime(53.0, session, true), 2.0, 1e-6);
});

Deno.test("repeated 2 Hz readings of the same second do not double-sample or shift zeroT", () => {
  const clock = new BattleClockEstimator();
  const session = { start: 10.0 };

  clock.update(10.0, sample(10.0, 300), true, session.start);
  clock.update(10.5, sample(10.5, 300), true, session.start);
  clock.update(11.0, sample(11.0, 299), true, session.start);
  clock.update(11.5, sample(11.5, 299), true, session.start);
  clock.update(12.0, sample(12.0, 298), true, session.start);
  clock.update(12.5, sample(12.5, 298), true, session.start);

  assertEquals(clock.confirmedSamples, 2);
  assertClose(clock.zeroT!, 10.0, 1e-6);

  clock.reset();
  assertEquals(clock.duration, null);
  assertEquals(clock.zeroT, null);
  assertEquals(clock.confirmedSamples, 0);
});
