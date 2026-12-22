/** File analysis is indexed in absolute media seconds, independent of playback. */
import type { PipelineEvent, PipelineOptions } from "./pipeline.ts";

type NameUpdate = Parameters<NonNullable<PipelineOptions["onName"]>>[0];
type Target = { ids: number[]; label?: string };

function killLabel(name: string | null, meaning: string | null) {
  const clean = (s: string | null) =>
    Array.from(s?.replace(/\s+/g, " ").trim() ?? "").slice(0, 64).join("");
  const original = clean(name);
  const translated = clean(meaning);
  return original && translated && original !== translated
    ? original + " · " + translated
    : original;
}

type Marker = {
  id: number;
  t: number;
  battle: number;
  kind: "session_start" | "session_end" | "kill" | "death" | "assist";
  label?: string;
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
  readonly #targets?: Map<string, Target>;
  #lastSentAt = -Infinity;

  constructor(start = 0, firstPassEnd = Infinity, options = { names: false }) {
    this.#progress = { status: "analyzing", start, through: start };
    this.#firstPassEnd = firstPassEnd;
    if (options.names) this.#targets = new Map();
  }

  // NameBook starts a new sequence of identities in each battle. Keep these
  // keys private, even when the player has opted in to replay translation.
  #target(battle: number, id: number): Target | undefined {
    if (!this.#targets || id <= 0) return;
    const key = battle + ":" + id;
    let target = this.#targets.get(key);
    if (!target) {
      target = { ids: [] };
      this.#targets.set(key, target);
    }
    return target;
  }

  // Translations can arrive after EOF. Replace only the affected markers,
  // preserving IDs, timestamps and previously handed-out snapshots.
  rename(update: NameUpdate): TimelineMessage | null {
    if (!this.#targets) return null;
    const target = this.#target(update.battle_id, update.id);
    const label = killLabel(update.victim, update.meaning);
    if (!target || !label) return null;
    for (const alias of update.merged) {
      const key = update.battle_id + ":" + alias;
      const other = this.#targets.get(key);
      if (other && other !== target) target.ids.push(...other.ids);
      this.#targets.set(key, target);
    }
    target.label = label;
    const events: Marker[] = [];
    for (const id of target.ids) {
      const marker = this.#events[id - 1];
      if (marker.label === label) continue;
      const updated = { ...marker, label };
      this.#events[id - 1] = updated;
      events.push(updated);
    }
    return events.length
      ? { type: "timeline", replace: false, ...this.#progress, events }
      : null;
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
      // Exclude roster signals, death_end, tactical events and raw OCR rows.
      if (
        event.type !== "kill" && event.type !== "death" &&
        event.type !== "assist" && event.type !== "session_start" &&
        event.type !== "session_end"
      ) continue;
      if (
        !Number.isFinite(event.t) || event.t < p.start ||
        event.t >= this.#firstPassEnd
      ) continue;
      const marker: Marker = {
        id: this.#events.length + 1,
        kind: event.type,
        t: event.t,
        battle: event.battle_id,
      };
      if (this.#targets && event.type === "kill") {
        const target = this.#target(marker.battle, event.victim_id);
        target?.ids.push(marker.id);
        const label = target?.label ??
          killLabel(event.victim, event.victim_meaning);
        if (label) marker.label = label;
      }
      this.#events.push(marker);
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
