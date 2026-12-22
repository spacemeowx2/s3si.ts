/** File analysis is indexed in absolute media seconds, independent of playback. */
import type { PipelineEvent, PipelineOptions } from "./pipeline.ts";
import type { SpecialSide } from "./special_hud.ts";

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

type Marker =
  & {
    id: number;
    t: number;
    battle: number;
    label?: string;
  }
  & (
    | {
      kind:
        | "session_start"
        | "session_end"
        | "kill"
        | "death"
        | "death_end"
        | "assist";
    }
    | { kind: "wipeout"; side: SpecialSide }
    | {
      kind: "special_ready" | "special_used";
      side: SpecialSide;
      slot: number;
    }
    | {
      kind: "death_with_special";
      side: SpecialSide;
      slot: number;
      is_self: boolean;
    }
  );

type Progress = {
  status: "analyzing" | "complete" | "error";
  start: number;
  through: number;
  limit?: number;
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
  #openDeath?: { session: number; episode: number; battle: number; t: number };

  constructor(start = 0, firstPassEnd = Infinity, options: {
    names: boolean;
    duration?: number;
  } = { names: false }) {
    this.#progress = { status: "analyzing", start, through: start };
    // A CLI --duration scan may finish before media EOF. Only that section
    // of the original file becomes available for seeking.
    if (
      options.duration && options.duration > 0 &&
      Number.isFinite(options.duration)
    ) {
      this.#progress.limit = Math.min(firstPassEnd, start + options.duration);
    }
    this.#firstPassEnd = this.#progress.limit ?? firstPassEnd;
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

  // Keep the wire format independent of raw pipeline payloads (OCR, names,
  // identities). The only optional label is added by the opt-in kill path.
  #marker(event: PipelineEvent): Marker | null {
    const id = this.#events.length + 1;
    const { type: kind, t } = event;
    if (kind === "death_end") {
      // Fusion can close an episode after session_end or at EOF. It is not
      // a confirmed respawn and carries no battle_id of its own.
      const death = this.#openDeath;
      if (
        !death || death.session !== event.session_id ||
        death.episode !== event.episode_id || t < death.t
      ) return null;
      this.#openDeath = undefined;
      return { id, kind, t, battle: death.battle };
    }
    const battle = event.battle_id;
    switch (kind) {
      case "session_start":
        this.#openDeath = undefined;
        return { id, kind, t, battle };
      case "death":
        // A last-frame ledger recovery (-1) has no paired temporal episode.
        if (event.episode_id >= 0) {
          this.#openDeath = {
            session: event.session_id,
            episode: event.episode_id,
            battle,
            t,
          };
        }
        return { id, kind, t, battle };
      case "session_end":
      case "kill":
      case "assist":
        return { id, kind, t, battle };
      case "wipeout":
        // The side that lost all four players. Use recording t, not battle_t.
        return { id, kind, t, battle, side: event.side };
      case "special_ready":
      case "special_used":
      case "death_with_special": {
        const { side, slot } = event;
        if (!Number.isInteger(slot) || slot < 0 || slot > 3) return null;
        return kind === "death_with_special"
          ? { id, kind, t, battle, side, slot, is_self: event.is_self }
          : { id, kind, t, battle, side, slot };
      }
    }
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
      if (
        !Number.isFinite(event.t) || event.t < p.start ||
        event.t >= this.#firstPassEnd
      ) continue;
      const marker = this.#marker(event);
      if (!marker) continue;
      // Every visible marker must already be seekable in the same message.
      p.through = Math.max(p.through, marker.t);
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
