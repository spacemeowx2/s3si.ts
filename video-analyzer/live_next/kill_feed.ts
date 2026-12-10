/**
 * Physical kill-feed counting and OCR label enrichment.
 *
 * This module answers one question: *is this a distinct kill?*  It never asks
 * how a name is spelled.  A kill exists when a visual card track appears,
 * persists, and is confirmed, or when an external causal source (YOLO marker,
 * top-HUD enemy death) supplies a stable physical id.  OCR readings only
 * refresh the label of an event that already exists.
 */

import { normalizeName } from "./text.ts";
import { FEED_CARD_PITCH } from "./feed_cards.ts";

export type FeedObservation = {
  marker?: string | null;
  victim?: string | null;
  /** Raw row identity; label folding only. */
  key?: string | null;
  confidence?: number;
  /** Vertical position inside the feed crop. */
  y?: number;
  /** Visual card signature; disambiguates a shifted card, never identity. */
  hash?: number;
};

export type EventSource = "card" | "yolo" | "enemy_death";

/**
 * Unified physical/causal event input.  `feedRows` is the pipeline's card
 * shorthand; YOLO and top-HUD gates use the same shape, so PR #143 needs no
 * second counter.  `id` is the stable physical identity for non-card sources.
 */
export type EventInput = {
  source: EventSource;
  id?: string | number;
  marker?: string | null;
  victim?: string | null;
  confidence?: number;
  y?: number;
  hash?: number;
};

export type KillInfo = {
  id: number;
  t: number;
  marker: string;
  victim: string | null;
  confidence: number;
  session_id: number | null;
};

/** Game-UI card timing: confirm, fade, and toast lifetime. */
const CARD_CONFIRM_SECONDS = 0.4;
const CARD_RELEASE_SECONDS = 0.6;
const CARD_MAX_LIFETIME_SECONDS = 4.5;
const CARD_MIN_READS = 2;
/**
 * A slot is only reusable after the card was really gone this long.  One
 * dropped OCR frame or a changed FNV signature is not a new card.
 */
const CARD_REPLACE_GAP_SECONDS = 0.6;
/** Same-slot re-emit cooldown; a new card below must shift the old one up. */
const CARD_REEMIT_COOLDOWN_SECONDS = 2.5;
/** Stacked cards are one pitch apart; a quarter pitch is slider jitter. */
const CARD_SLOT_TOLERANCE = FEED_CARD_PITCH / 4;
/** Guards 10 Hz timestamps such as 0.9 - 0.3 = 0.6000000001. */
const EPS = 1e-6;

type Label = { raw: string; confidence: number; hits: number };
type Track = {
  marker: string;
  firstT: number;
  lastT: number;
  y: number | null;
  hash: number | null;
  reads: number;
  /** Time this track emitted its event; cooldown for same-slot reuse. */
  emittedAt: number | null;
  /** Consecutive tracker updates without a reading; OCR gaps vs a new card. */
  missed: number;
  labels: Map<string, Label>;
  event: KillInfo | null;
};
type External = {
  firstT: number;
  lastT: number;
  labels: Map<string, Label>;
  event: KillInfo;
};
type Row = {
  marker: string;
  victim: string | null;
  confidence: number;
  y: number | null;
  hash: number | null;
};

/** Collapse duplicate OCR rows for the same physical slot in one frame. */
function dedupeRows(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (const row of rows) {
    const seen = out.find((other) =>
      other.marker === row.marker && other.y !== null && row.y !== null &&
      Math.abs(other.y - row.y) <= CARD_SLOT_TOLERANCE
    );
    if (!seen) {
      out.push(row);
      continue;
    }
    const longer = [...(row.victim ?? "")].length -
      [...(seen.victim ?? "")].length;
    if (
      row.confidence > seen.confidence ||
      (row.confidence === seen.confidence && longer > 0)
    ) {
      seen.victim = row.victim;
      seen.confidence = row.confidence;
      seen.hash = row.hash ?? seen.hash;
    }
  }
  return out;
}

/** Same-slot rows whose first normalized glyph differs are different players. */
function clearlyDifferent(a: string | null, b: string | null): boolean {
  const left = a ? normalizeName(a) : "";
  const right = b ? normalizeName(b) : "";
  if (!left || !right || left === right) return false;
  return [...left][0] !== [...right][0];
}

function readLabel(
  labels: Map<string, Label>,
  value: string | null | undefined,
  confidence: number,
): void {
  const raw = value?.trim();
  const key = raw ? normalizeName(raw) : "";
  if (!raw || !key) return;
  const seen = labels.get(key);
  if (!seen) {
    labels.set(key, { raw, confidence, hits: 1 });
    return;
  }
  seen.hits++;
  if (confidence > seen.confidence) {
    seen.confidence = confidence;
    seen.raw = raw;
  }
}

/** Once a reading is this confident, prefer the longer, stable spelling. */
const LABEL_CONFIDENCE_FLOOR = 0.85;

/**
 * Best label for one physical card.
 *
 * A one-glyph truncation can out-score the full name slightly (`评` 0.99 vs
 * `评审员A` 0.96), so raw confidence cannot be the primary key.  Above the
 * floor, the longer spelling wins (truncations are prefixes, not inventions);
 * below it, confidence still wins.
 */
function bestLabel(labels: Map<string, Label>): Label | null {
  let best: Label | null = null;
  for (const entry of labels.values()) {
    if (!best) {
      best = entry;
      continue;
    }
    const confident = entry.confidence >= LABEL_CONFIDENCE_FLOOR;
    const bestConfident = best.confidence >= LABEL_CONFIDENCE_FLOOR;
    if (confident !== bestConfident) {
      if (confident) best = entry;
      continue;
    }
    if (!confident) {
      if (entry.confidence > best.confidence) best = entry;
      continue;
    }
    const longer = [...entry.raw].length - [...best.raw].length;
    if (longer > 0 && (entry.hits >= 2 || best.hits < 2)) {
      best = entry;
      continue;
    }
    if (
      longer === 0 && (entry.confidence > best.confidence ||
        (entry.confidence === best.confidence && entry.hits > best.hits))
    ) {
      best = entry;
    }
  }
  return best;
}

export class KillFeedCounter {
  #open: Track[] = [];
  #external = new Map<string, External>();
  #events: KillInfo[] = [];
  #nextId = 0;
  #maxEvents: number;
  /** Per-slot emit cooldown for single-row y jitter (10–17 px). */
  #recentEmits: Array<
    { t: number; y: number; marker: string; event: KillInfo }
  > = [];

  constructor(maxEvents = Infinity) {
    this.#maxEvents = maxEvents;
  }

  get events(): KillInfo[] {
    return this.#events;
  }

  update(
    cards: FeedObservation[],
    inputs: EventInput[],
    t: number,
    sessionId: number | null,
  ): KillInfo[] {
    this.#prune(t);
    const rows: Row[] = dedupeRows(
      [...cards, ...inputs.filter((e) => e.source === "card")]
        .filter((item) => item.marker === "kill" || item.marker === "assist")
        .map((item) => ({
          marker: item.marker!,
          victim: item.victim ?? null,
          confidence: item.confidence ?? 1,
          y: item.y ?? null,
          hash: item.hash ?? null,
        })),
    );
    this.#open = this.#open.filter((track) => !this.#reused(track, rows, t));

    const assigned = this.#assign(rows);
    const matched = new Set(assigned.values());
    for (let j = 0; j < this.#open.length; j++) {
      if (matched.has(j)) this.#open[j].missed = 0;
      else this.#open[j].missed++;
    }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const index = assigned.get(i);
      if (index === undefined) {
        const track: Track = {
          marker: row.marker,
          firstT: t,
          lastT: t,
          y: row.y,
          hash: row.hash,
          reads: 1,
          missed: 0,
          emittedAt: null,
          labels: new Map(),
          event: null,
        };
        readLabel(track.labels, row.victim, row.confidence);
        this.#open.push(track);
        continue;
      }
      const track = this.#open[index];
      track.lastT = t;
      if (row.y !== null) track.y = row.y;
      if (row.hash !== null) track.hash = row.hash;
      track.reads++;
      readLabel(track.labels, row.victim, row.confidence);
      if (track.event) this.#refresh(track.event, track.labels);
    }

    const events = this.#open
      .filter((track) =>
        !track.event && track.reads >= CARD_MIN_READS &&
        t - track.firstT + EPS >= CARD_CONFIRM_SECONDS
      )
      .filter((track) => {
        if (track.y === null) return true;
        const label = bestLabel(track.labels);
        const recent = this.#recentSlot(
          track.marker,
          track.y,
          label?.raw ?? null,
          t,
          rows.length === 1,
        );
        if (!recent) return true;
        // One visible row whose y jittered 10–17 px, or the same victim name
        // re-read in the same slot inside one toast lifetime, continues the
        // previous event and cannot emit again.
        track.event = recent.event;
        track.emittedAt = recent.t;
        return false;
      })
      .map((track) => this.#emit(track, t, sessionId));

    for (const input of inputs) {
      if (
        input.source === "card" ||
        (input.marker !== "kill" && input.marker !== "assist")
      ) continue;
      const event = this.#externalEvent(input, t, sessionId);
      if (event) events.push(event);
    }
    return events;
  }

  /**
   * Same-slot replacement requires a real disappearance gap, a changed visual
   * signature, and the same-slot cooldown.  A continuous card with FNV hash
   * jitter is never a new card; a new card below must shift the old one up.
   */
  #reused(track: Track, rows: Row[], t: number): boolean {
    if (track.y === null) return false;
    const topY = track.y - FEED_CARD_PITCH;
    if (
      rows.some((row) =>
        row.marker === track.marker && row.y !== null &&
        Math.abs(row.y - topY) <= CARD_SLOT_TOLERANCE
      )
    ) return false;
    const oldName = bestLabel(track.labels)?.raw ?? null;
    const nameChanged = rows.some((row) =>
      row.marker === track.marker && row.y !== null &&
      Math.abs(row.y - track.y!) <= CARD_SLOT_TOLERANCE &&
      clearlyDifferent(oldName, row.victim)
    );
    // A real gap with a clearly different victim is a new card even at 0.6 s
    // (en1 91.8 `み` -> 92.4 `CCh`), and bypasses the same-card cooldown.
    if (nameChanged && t - track.lastT + EPS >= CARD_REPLACE_GAP_SECONDS) {
      return true;
    }
    const changed = rows.some((row) =>
      row.marker === track.marker && row.y !== null &&
      Math.abs(row.y - track.y!) <= CARD_SLOT_TOLERANCE &&
      row.hash !== null && track.hash !== null && row.hash !== track.hash
    );
    if (!changed) return false;
    if (t - track.lastT < CARD_REPLACE_GAP_SECONDS + EPS) return false;
    return track.emittedAt === null ||
      t - track.emittedAt > CARD_REEMIT_COOLDOWN_SECONDS + EPS;
  }

  #assign(rows: Row[]): Map<number, number> {
    type Candidate = { row: number; track: number; score: number; dy: number };
    const candidates: Candidate[] = [];
    for (let i = 0; i < rows.length; i++) {
      for (let j = 0; j < this.#open.length; j++) {
        const row = rows[i];
        const track = this.#open[j];
        if (row.marker !== track.marker) continue;
        if (row.y === null || track.y === null) {
          candidates.push({ row: i, track: j, score: 1, dy: 0 });
          continue;
        }
        const dy = Math.abs(row.y - track.y);
        const hash = row.hash !== null && track.hash !== null &&
          row.hash === track.hash;
        const sameSlot = dy <= CARD_SLOT_TOLERANCE;
        const topY = track.y - FEED_CARD_PITCH;
        const topRow = rows.some((item) =>
          item.marker === track.marker && item.y !== null &&
          Math.abs(item.y - topY) <= CARD_SLOT_TOLERANCE
        );
        const bottomRow = rows.some((item) =>
          item.marker === track.marker && item.y !== null &&
          Math.abs(item.y - track.y!) <= CARD_SLOT_TOLERANCE
        );
        // If another open track already owns the upper slot, this track has
        // not shifted; both stacked identities keep their own rows.
        const topTaken = this.#open.some((other, k) =>
          k !== j && other.marker === track.marker && other.y !== null &&
          Math.abs(other.y - topY) <= CARD_SLOT_TOLERANCE
        );
        const shiftUp = topRow && !topTaken;
        if (!sameSlot && !shiftUp) continue;
        // A new card under an old one is the feed queue: prefer matching the
        // old track to the upper row so the lower row opens a new track.
        const queueShift = shiftUp && bottomRow;
        candidates.push({
          row: i,
          track: j,
          score: (queueShift ? 4 : 2) + (hash ? 2 : 0),
          dy,
        });
      }
    }
    candidates.sort((a, b) =>
      b.score - a.score || a.dy - b.dy || a.row - b.row || a.track - b.track
    );
    const usedRows = new Set<number>();
    const usedTracks = new Set<number>();
    const assignment = new Map<number, number>();
    for (const item of candidates) {
      if (usedRows.has(item.row) || usedTracks.has(item.track)) continue;
      usedRows.add(item.row);
      usedTracks.add(item.track);
      assignment.set(item.row, item.track);
    }
    return assignment;
  }

  #recentSlot(
    marker: string,
    y: number,
    victim: string | null,
    t: number,
    singleRow: boolean,
  ): { t: number; y: number; marker: string; event: KillInfo } | null {
    const half = FEED_CARD_PITCH / 2;
    const name = victim ? normalizeName(victim) : "";
    for (const recent of this.#recentEmits) {
      if (recent.marker !== marker) continue;
      if (Math.abs(recent.y - y) > half + EPS) continue;
      const recentName = recent.event.victim
        ? normalizeName(recent.event.victim)
        : "";
      if (
        name && recentName && name === recentName &&
        t - recent.t <= CARD_MAX_LIFETIME_SECONDS + EPS
      ) {
        return recent;
      }
      if (
        singleRow && t - recent.t <= CARD_REEMIT_COOLDOWN_SECONDS + EPS &&
        !clearlyDifferent(victim, recent.event.victim)
      ) {
        return recent;
      }
    }
    return null;
  }

  #emit(track: Track, t: number, sessionId: number | null): KillInfo {
    const label = bestLabel(track.labels);
    const event: KillInfo = {
      id: this.#nextId++,
      t: track.firstT,
      marker: track.marker,
      victim: label?.raw ?? null,
      confidence: label?.confidence ?? 1,
      session_id: sessionId,
    };
    track.event = event;
    track.emittedAt = t;
    if (track.y !== null) {
      this.#recentEmits.push({
        t,
        y: track.y,
        marker: track.marker,
        event,
      });
      this.#recentEmits = this.#recentEmits.filter((item) =>
        t - item.t <= CARD_MAX_LIFETIME_SECONDS + EPS
      );
    }
    this.#events.push(event);
    this.#trim();
    return event;
  }

  #refresh(event: KillInfo, labels: Map<string, Label>): void {
    const label = bestLabel(labels);
    if (!label) return;
    event.victim = label.raw;
    event.confidence = Math.max(event.confidence, label.confidence);
  }

  #externalEvent(
    input: EventInput,
    t: number,
    sessionId: number | null,
  ): KillInfo | null {
    const key = `${input.source}:${
      input.id ?? input.victim ?? input.y ?? "unknown"
    }`;
    const old = this.#external.get(key);
    if (
      old && t - old.lastT <= CARD_RELEASE_SECONDS + EPS &&
      t - old.firstT <= CARD_MAX_LIFETIME_SECONDS + EPS
    ) {
      old.lastT = t;
      readLabel(old.labels, input.victim, input.confidence ?? 1);
      this.#refresh(old.event, old.labels);
      return null;
    }
    const labels = new Map<string, Label>();
    readLabel(labels, input.victim, input.confidence ?? 1);
    const label = bestLabel(labels);
    const event: KillInfo = {
      id: this.#nextId++,
      t,
      marker: input.marker!,
      victim: label?.raw ?? null,
      confidence: label?.confidence ?? 1,
      session_id: sessionId,
    };
    this.#events.push(event);
    this.#trim();
    this.#external.set(key, { firstT: t, lastT: t, labels, event });
    return event;
  }

  #prune(t: number): void {
    this.#open = this.#open.filter((track) => {
      if (t - track.lastT <= CARD_RELEASE_SECONDS + EPS) return true;
      // An emitted card may be re-read after an OCR gap; keep its identity
      // until the toast lifetime, but not past it once the slot is empty.
      return track.event !== null &&
        t - track.firstT <= CARD_MAX_LIFETIME_SECONDS + EPS;
    });
    this.#recentEmits = this.#recentEmits.filter((item) =>
      t - item.t <= CARD_MAX_LIFETIME_SECONDS + EPS
    );
    for (const [key, item] of this.#external) {
      if (
        t - item.lastT > CARD_RELEASE_SECONDS + EPS ||
        t - item.firstT > CARD_MAX_LIFETIME_SECONDS + EPS
      ) {
        this.#external.delete(key);
      }
    }
  }

  #trim(): void {
    if (
      Number.isFinite(this.#maxEvents) && this.#events.length > this.#maxEvents
    ) {
      this.#events.splice(0, this.#events.length - this.#maxEvents);
    }
  }

  finalize(): void {
    this.#open = [];
    this.#external.clear();
    this.#recentEmits = [];
  }

  /**
   * Battle boundary: emitted identities survive (the same card may still be
   * visible), but unconfirmed pre-battle cards and external ids are dropped.
   */
  resetSession(): void {
    this.#open = this.#open.filter((track) => track.event !== null);
    this.#external.clear();
    this.#recentEmits = [];
  }
}
