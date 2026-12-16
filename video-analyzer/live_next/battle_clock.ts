/**
 * Robust battle-clock anchor estimator (`0:00..5:00+`) from 2 Hz timer OCR.
 *
 * A single OCR misread during the pre-match countdown (e.g. `5:00 -> 0:54`
 * over 0.4 s) must not poison `battle_t` for the rest of the match:
 *   - confirmed zero-time samples require a positive countdown drop whose size
 *     matches elapsed wall time `dt` within a tight rate tolerance;
 *   - a recent reading window lets valid ticks (`299 -> 298 -> 297`) recover
 *     immediately even across one or more outlier frames;
 *   - the unconfirmed initial fallback rejects implausible jumps far before
 *     `sessionStart`, and is always overridden by the first confirmed sample.
 */

export type TimerSample = {
  t: number;
  seconds: number | null;
  confidence: number;
};

/** Same acceptance floor as the offline adapter: low-confidence timer reads
 * are loading-screen noise, not battle time. */
export const MIN_TIMER_CONFIDENCE = 0.8;

/** Number of rate-consistent tick samples used for the median zero anchor. */
const MAX_ZERO_SAMPLES = 5;
/** Maximum wall-clock span between two readings used for a rate check. */
const MAX_RATE_PAIR_SECONDS = 20;
/** Maximum distinct recent timer readings retained for outlier recovery. */
const MAX_RECENT_READINGS = 12;
/**
 * Maximum amount an unconfirmed fallback `estZero` may precede `sessionStart`.
 * Mid-match starts still lock in 1 s later on the first rate-consistent pair.
 */
const MAX_FALLBACK_PRE_SESSION_SECONDS = 15;

export class BattleClockEstimator {
  #duration: number | null = null;
  #recent: Array<{ t: number; seconds: number }> = [];
  #sampledSeconds = new Set<number>();
  #zeroSamples: number[] = [];
  #zeroT: number | null = null;

  reset(): void {
    this.#duration = null;
    this.#recent = [];
    this.#sampledSeconds.clear();
    this.#zeroSamples = [];
    this.#zeroT = null;
  }

  get duration(): number | null {
    return this.#duration;
  }

  get zeroT(): number | null {
    return this.#zeroT;
  }

  get confirmedSamples(): number {
    return this.#zeroSamples.length;
  }

  update(
    t: number,
    timer: TimerSample,
    sessionOpen: boolean,
    sessionStart: number,
  ): void {
    if (
      !sessionOpen ||
      timer.seconds === null ||
      timer.confidence < MIN_TIMER_CONFIDENCE ||
      timer.seconds <= 0 ||
      timer.seconds > 300
    ) return;

    const seconds = timer.seconds;
    if (this.#duration === null) {
      if (seconds > 180) {
        this.#duration = 300;
      } else if (
        seconds >= 175 &&
        seconds <= 180 &&
        sessionStart >= 0 &&
        t - sessionStart <= 12
      ) {
        this.#duration = 180;
      }
    }

    const tail = this.#recent.length > 0
      ? this.#recent[this.#recent.length - 1]
      : null;
    if (tail && tail.seconds === seconds) {
      // Same displayed second repeated at 2 Hz: advance its timestamp so the
      // next tick measures elapsed time from the latest reading of this digit.
      tail.t = Math.max(tail.t, t);
      return;
    }

    const consistent = this.#hasConsistentDecrement(t, seconds);
    this.#pushRecent(t, seconds);

    if (this.#duration === null) return;
    if (seconds >= this.#duration) return;

    const estZero = t - (this.#duration - seconds);
    if (
      consistent &&
      !this.#sampledSeconds.has(seconds) &&
      this.#zeroSamples.length < MAX_ZERO_SAMPLES
    ) {
      this.#sampledSeconds.add(seconds);
      this.#zeroSamples.push(estZero);
      const sorted = [...this.#zeroSamples].sort((a, b) => a - b);
      this.#zeroT = sorted[Math.floor(sorted.length / 2)];
    } else if (
      this.#zeroT === null &&
      this.#zeroSamples.length === 0 &&
      sessionStart >= 0 &&
      estZero >= sessionStart - MAX_FALLBACK_PRE_SESSION_SECONDS
    ) {
      this.#zeroT = estZero;
    }
  }

  battleTime(
    t: number,
    session: { start: number } | undefined,
    active: boolean,
  ): number {
    if (!session || !active) return 0;
    if (this.#zeroT !== null) return Math.max(0, t - this.#zeroT);
    if (this.#duration !== null) return 0;
    return Math.max(0, t - session.start);
  }

  #hasConsistentDecrement(t: number, seconds: number): boolean {
    for (let i = this.#recent.length - 1; i >= 0; i--) {
      const prev = this.#recent[i];
      const dt = t - prev.t;
      if (dt <= 0) continue;
      if (dt > MAX_RATE_PAIR_SECONDS) break;
      const drop = prev.seconds - seconds;
      if (drop <= 0) continue;
      const tolerance = Math.max(3, dt * 0.5 + 2);
      if (Math.abs(drop - dt) <= tolerance) return true;
    }
    return false;
  }

  #pushRecent(t: number, seconds: number): void {
    this.#recent.push({ t, seconds });
    while (
      this.#recent.length > MAX_RECENT_READINGS ||
      (this.#recent.length > 1 &&
        t - this.#recent[0].t > MAX_RATE_PAIR_SECONDS)
    ) {
      this.#recent.shift();
    }
  }
}
