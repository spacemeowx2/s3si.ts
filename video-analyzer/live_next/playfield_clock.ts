/**
 * The one playfield clock.
 *
 * Assist causality needs a clock that only advances while the playfield is
 * visible: gap, age, episode velocity and the ±1.5 s enemy-death pairing all
 * mean "seconds of Splatoon", not "seconds of recording".  The analyzer clock
 * (`frame.t`) keeps running through an open map, a death cam and a menu, so
 * every consumer used to re-implement its own pause bookkeeping — and they
 * disagreed (D2: `AssistEpisodeTracker` shifted episode timestamps by the pause
 * length while `EnemyDeathGate` kept raw `frame.t`, so after a death cam the
 * episode no longer overlapped its death).
 *
 * `PlayfieldClock` is the only producer of `PlayfieldTimeSec`.  It is driven
 * once per frame by the pipeline, freezes on `pause()`, resumes on `resume()`,
 * and can map an instant back to the analyzer clock for the wire protocol
 * (`toWall`), which is the one place the two clocks meet.
 */

import {
  playfieldSec,
  type PlayfieldTimeSec,
  wallSec,
  type WallTimeSec,
} from "./domain_types.ts";

/**
 * How long a pause is remembered.
 *
 * `toWall()` needs every pause that happened *after* the instant being mapped,
 * and episodes are only mapped within a few seconds of their last hit.  Keeping
 * ten minutes covers a whole match with room to spare while bounding memory on
 * a marathon stream.
 */
export const PLAYFIELD_PAUSE_RETAIN_SECONDS = 600;

type Pause = {
  startWall: WallTimeSec;
  /** `null` while the pause is still open. */
  endWall: WallTimeSec | null;
  /** Playfield time at the moment the pause started. */
  startPlayfield: PlayfieldTimeSec;
};

export class PlayfieldClock {
  #pauses: Pause[] = [];
  /** Durations of pauses already pruned out of `#pauses`. */
  #prunedPaused = 0;
  #lastPlayfield = playfieldSec(0);
  #paused = false;

  /** Start a new battle: the playfield clock restarts at zero. */
  reset(): void {
    this.#pauses = [];
    this.#prunedPaused = 0;
    this.#lastPlayfield = playfieldSec(0);
    this.#paused = false;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** The last instant handed out; never moves backwards. */
  get now(): PlayfieldTimeSec {
    return this.#lastPlayfield;
  }

  /** Total seconds the playfield has been hidden so far. */
  pausedSeconds(): number {
    let total = this.#prunedPaused;
    for (const pause of this.#pauses) {
      const end = pause.endWall ?? pause.startWall;
      total += Math.max(0, end - pause.startWall);
    }
    return total;
  }

  /**
   * Advance to `wall` and return the playfield instant.
   *
   * Call this exactly once per frame, before anything that needs "now".  While
   * paused the value is frozen, and it is clamped so a reconnect (or a file
   * seek) that sends `frame.t` backwards cannot make time run backwards.
   */
  at(wall: WallTimeSec): PlayfieldTimeSec {
    const now = this.toPlayfield(wall);
    if (now > this.#lastPlayfield) this.#lastPlayfield = now;
    return this.#lastPlayfield;
  }

  /** Freeze the clock (open map, death cam, menu).  Idempotent. */
  pause(wall: WallTimeSec): void {
    if (this.#paused) return;
    const startPlayfield = this.at(wall);
    this.#pauses.push({ startWall: wall, endWall: null, startPlayfield });
    this.#paused = true;
  }

  /** Resume the clock.  The hidden interval is not playfield time.  Idempotent. */
  resume(wall: WallTimeSec): void {
    if (!this.#paused) return;
    const pause = this.#pauses[this.#pauses.length - 1];
    pause.endWall = wall > pause.startWall ? wall : pause.startWall;
    this.#paused = false;
    this.#prune(wall);
  }

  /**
   * Map an analyzer-clock instant to playfield time without advancing.
   *
   * Used for evidence that carries its own timestamp (a kill-feed row read on
   * this frame) rather than the frame clock.  An instant inside a pause maps to
   * the pause's start, where the playfield clock stopped.
   */
  toPlayfield(wall: WallTimeSec): PlayfieldTimeSec {
    let paused = this.#prunedPaused;
    for (const pause of this.#pauses) {
      if (wall <= pause.startWall) break;
      if (pause.endWall === null) return pause.startPlayfield;
      if (wall >= pause.endWall) {
        paused += pause.endWall - pause.startWall;
        continue;
      }
      return pause.startPlayfield;
    }
    return playfieldSec(wall - paused);
  }

  /**
   * Map a playfield instant back to the analyzer clock.
   *
   * This is the only sanctioned crossing back into `frame.t` time, used when an
   * assist is put on the wire: the badge happened at that analyzer instant, so
   * a pause *after* it must not shift it (which is exactly what the old
   * `resume()` timestamp shift did).
   */
  toWall(playfield: PlayfieldTimeSec): WallTimeSec {
    let paused = this.#prunedPaused;
    for (const pause of this.#pauses) {
      // A pause starting at or after this instant happened later in playfield
      // time, so its duration is not part of this instant's wall time.
      if (pause.startPlayfield >= playfield) break;
      const end = pause.endWall ?? pause.startWall;
      paused += Math.max(0, end - pause.startWall);
    }
    return wallSec(playfield + paused);
  }

  /** Drop pauses that can no longer be consulted, keeping their duration. */
  #prune(wall: WallTimeSec): void {
    while (this.#pauses.length > 0) {
      const pause = this.#pauses[0];
      if (pause.endWall === null) return;
      if (wall - pause.endWall < PLAYFIELD_PAUSE_RETAIN_SECONDS) return;
      this.#prunedPaused += pause.endWall - pause.startWall;
      this.#pauses.shift();
    }
  }
}
