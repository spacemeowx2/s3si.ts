/**
 * Upstream capture drops, counted from ffmpeg's stderr.
 *
 * A saturated CPU starves ffmpeg's dshow/avfoundation reader long before the
 * pipeline notices: DirectShow prints `real-time buffer ... frame dropped!`
 * once per discarded frame (and then compresses the repeats into
 * `Last message repeated N times`). Those frames never reach this process, so
 * the mailbox queue stays empty and `dropped_frames` stays 0 — the exact
 * combination that used to paint a green "running smoothly" pill while 99% of
 * the game went unanalysed (SpaceI5-950: 1546 explicit lines + 12148 repeats in
 * one match).
 *
 * The counter keeps a trailing window so `/healthz` can report both the session
 * total and "how bad is it right now".
 */

/** dshow prints one line per frame it had to drop. */
export const DSHOW_DROP = /real-time buffer .*frame dropped!/i;
/** ffmpeg collapses repeated identical messages into one summary line. */
export const REPEATED_LOG = /^Last message repeated (\d+) times?/i;

/** dshow log throttle and health window share this horizon. */
export const CAPTURE_DROP_WINDOW_MS = 5000;
/**
 * A single `Last message repeated N times` summary above this is a corrupt or
 * unrelated line, not a frame count; counting it would poison the totals.
 */
export const CAPTURE_REPEAT_LIMIT = 1_000_000;

export type CaptureDropSample = {
  /** Drops observed since this counter was created. */
  total: number;
  /** Drops observed inside the trailing window. */
  recent: number;
};

/**
 * Counts explicit drop lines plus the `Last message repeated N times` summary
 * that follows them. A repeat line is only attributed to drops when the
 * previous message was a drop; ffmpeg repeats whatever it printed last, and a
 * `Last message repeated` after an unrelated warning must not fake a drop.
 */
export class CaptureDropCounter {
  #entries: Array<{ at: number; count: number }> = [];
  #total = 0;
  #lastWasDrop = false;
  #windowMs: number;

  constructor(windowMs = CAPTURE_DROP_WINDOW_MS) {
    this.#windowMs = Math.max(500, windowMs);
  }

  /**
   * Accounts for one stderr line and returns how many drops it represented.
   * Call this for every line, before any log throttling.
   */
  observe(line: string, now = performance.now()): number {
    if (DSHOW_DROP.test(line)) {
      this.#record(1, now);
      this.#lastWasDrop = true;
      return 1;
    }
    const repeat = REPEATED_LOG.exec(line.trim());
    if (repeat && this.#lastWasDrop) {
      // Consume the summary once: a second repeat line is a new message.
      this.#lastWasDrop = false;
      const count = Number(repeat[1]);
      if (
        !Number.isFinite(count) || count <= 0 || count > CAPTURE_REPEAT_LIMIT
      ) {
        return 0;
      }
      const drops = Math.round(count);
      this.#record(drops, now);
      return drops;
    }
    this.#lastWasDrop = false;
    return 0;
  }

  get total(): number {
    return this.#total;
  }

  /** Drops still inside the trailing window (at `now`). */
  recent(now = performance.now()): number {
    this.#prune(now);
    let sum = 0;
    for (const entry of this.#entries) sum += entry.count;
    return sum;
  }

  sample(now = performance.now()): CaptureDropSample {
    return { total: this.#total, recent: this.recent(now) };
  }

  reset(): void {
    this.#entries = [];
    this.#total = 0;
    this.#lastWasDrop = false;
  }

  #record(count: number, at: number): void {
    this.#total += count;
    this.#entries.push({ at, count });
    this.#prune(at);
  }

  #prune(now: number): void {
    const cutoff = now - this.#windowMs;
    while (this.#entries.length > 0 && this.#entries[0].at < cutoff) {
      this.#entries.shift();
    }
  }
}
