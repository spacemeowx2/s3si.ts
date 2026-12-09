/**
 * Post-match linger.
 *
 * A battle session closes as soon as the result/menu screen is authoritative,
 * but a streamer still wants to read the final K/D and team panel.  The server
 * therefore keeps the last live state broadcast `active` for a short, user
 * configured window after `session_end`.  Starting a new battle resets the
 * window immediately, so the new session never inherits the previous panel.
 *
 * The logic lives here (not inline in `server.ts`) so the countdown, the
 * `0`-seconds opt-out and the new-battle reset are covered by unit tests.
 */

import type { PipelineState } from "./pipeline.ts";

export const DEFAULT_POST_MATCH_LINGER_SEC = 15;
export const MIN_POST_MATCH_LINGER_SEC = 0;
export const MAX_POST_MATCH_LINGER_SEC = 60;

/** Clamp a UI/file value to whole seconds in the documented range. */
export function normalizePostMatchLingerSec(value: unknown): number {
  const seconds = typeof value === "number" && Number.isFinite(value)
    ? Math.round(value)
    : DEFAULT_POST_MATCH_LINGER_SEC;
  return Math.max(
    MIN_POST_MATCH_LINGER_SEC,
    Math.min(MAX_POST_MATCH_LINGER_SEC, seconds),
  );
}

type LingerWindow = {
  /** Battle whose final panel is still on screen. */
  battleId: number;
  /** Pipeline time at which the session ended. */
  endT: number;
  /** Frozen `battle_t` so the timeline does not jump back to zero. */
  battleT: number;
};

export class PostMatchLinger {
  #seconds: number;
  #window: LingerWindow | null = null;
  #lastActiveBattleT = 0;

  constructor(seconds: number = DEFAULT_POST_MATCH_LINGER_SEC) {
    this.#seconds = normalizePostMatchLingerSec(seconds);
  }

  /** Current, clamped linger duration in seconds (`0` disables it). */
  get seconds(): number {
    return this.#seconds;
  }

  /** True while a finished battle's panel is being held open. */
  get lingering(): boolean {
    return this.#window !== null;
  }

  /**
   * Apply a live configuration change.  Shortening the window mid-countdown
   * takes effect on the next state, and `0` drops any pending hold at once.
   */
  setSeconds(seconds: number): void {
    this.#seconds = normalizePostMatchLingerSec(seconds);
    if (this.#seconds === 0) this.#window = null;
  }

  /** Remember the last live battle time for the frozen panel. */
  observe(state: PipelineState): void {
    if (state.active) this.#lastActiveBattleT = state.battle_t;
  }

  /** A new battle began: never show the previous battle's panel again. */
  startBattle(): void {
    this.#window = null;
    this.#lastActiveBattleT = 0;
  }

  /** A battle ended: freeze its final panel until the linger window expires. */
  endBattle(battleId: number, endT: number): void {
    this.#window = this.#seconds > 0 && battleId > 0
      ? {
        battleId,
        endT,
        battleT: this.#lastActiveBattleT,
      }
      : null;
  }

  /**
   * Return the state to broadcast.  During the window the panel stays visible
   * with its final stats; once the window lapses (or the battle id changes)
   * the caller's state is returned untouched and the hold is cleared.
   */
  apply(state: PipelineState): PipelineState {
    const window = this.#window;
    if (!window) return state;
    if (
      state.battle_id !== window.battleId ||
      state.t > window.endT + this.#seconds
    ) {
      this.#window = null;
      return state;
    }
    return {
      ...state,
      active: true,
      battle_t: window.battleT,
    };
  }
}
