/** File analysis is indexed in absolute media seconds, independent of playback. */
import type { PipelineEvent } from "./pipeline.ts";

type Marker = {
  id: number;
  t: number;
  battle: number;
  kind: "session_start" | "session_end" | "kill" | "death" | "assist";
};

type Progress = {
  status: "analyzing" | "complete" | "error";
  start: number;
  through: number;
};

export type TimelineMessage = Progress & {
  type: "timeline";
  replace: boolean;
  events: Marker[];
};

// One index per recording, including when no player is connected. Players
// seek locally. Neither opening a second window nor starting another battle
// changes an existing marker's ID or removes earlier battles.
export class ReplayTimeline {
  readonly #events: Marker[] = [];
  readonly #progress: Progress;
  readonly #firstPassEnd: number;
  #lastSentAt = -Infinity;

  constructor(start = 0, firstPassEnd = Infinity) {
    this.#progress = { status: "analyzing", start, through: start };
    this.#firstPassEnd = firstPassEnd;
  }

  get progress(): Progress {
    return { ...this.#progress };
  }

  snapshot(): TimelineMessage {
    return {
      type: "timeline",
      replace: true,
      ...this.#progress,
      events: this.#events.slice(),
    };
  }

  advance(
    t: number,
    events: readonly PipelineEvent[],
    now = performance.now(),
  ): TimelineMessage | null {
    const p = this.#progress;
    if (p.status !== "analyzing" || !Number.isFinite(t)) return null;
    p.through = Math.max(p.through, Math.min(t, this.#firstPassEnd));
    const offset = this.#events.length;
    for (const event of events) {
      // Exclude roster signals, death_end and tactical events. Only project
      // the fields required by the player, never names, OCR or translations.
      if (
        event.type !== "kill" && event.type !== "death" &&
        event.type !== "assist" && event.type !== "session_start" &&
        event.type !== "session_end"
      ) continue;
      if (
        !Number.isFinite(event.t) || event.t < p.start ||
        event.t >= this.#firstPassEnd
      ) continue;
      this.#events.push({
        id: this.#events.length + 1,
        kind: event.type,
        t: event.t,
        battle: event.battle_id,
      });
    }
    // The legacy --loop source advances monotonically past EOF. Only its
    // first pass has timestamps that exist in the recording.
    if (t >= this.#firstPassEnd) p.status = "complete";
    if (
      offset === this.#events.length && p.status === "analyzing" &&
      now - this.#lastSentAt < 250
    ) return null;
    this.#lastSentAt = now;
    return {
      type: "timeline",
      replace: false,
      ...p,
      events: this.#events.slice(offset),
    };
  }

  finish(status: "complete" | "error"): TimelineMessage | null {
    if (this.#progress.status !== "analyzing") return null;
    this.#progress.status = status;
    return { type: "timeline", replace: false, ...this.#progress, events: [] };
  }
}
