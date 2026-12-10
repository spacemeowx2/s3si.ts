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

/** Highest confidence, then longest spelling, then most readings. */
function bestLabel(labels: Map<string, Label>): Label | null {
  let best: Label | null = null;
  for (const entry of labels.values()) {
    const longer = best ? [...entry.raw].length - [...best.raw].length : 1;
    if (
      !best || entry.confidence > best.confidence ||
      (entry.confidence === best.confidence &&
        (longer > 0 || (longer === 0 && entry.hits > best.hits)))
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
    const rows: Row[] = [...cards, ...inputs.filter((e) => e.source === "card")]
      .filter((item) => item.marker === "kill")
      .map((item) => ({
        marker: "kill",
        victim: item.victim ?? null,
        confidence: item.confidence ?? 1,
        y: item.y ?? null,
        hash: item.hash ?? null,
      }));
    this.#open = this.#open.filter((track) => !this.#reused(track, rows, t));

    const assigned = this.#assign(rows);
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
      .map((track) => this.#emit(track, sessionId));

    for (const input of inputs) {
      if (input.source === "card" || input.marker !== "kill") continue;
      const event = this.#externalEvent(input, t, sessionId);
      if (event) events.push(event);
    }
    return events;
  }

  /** A slot is reusable after a fade (or toast lifetime) and a visual change. */
  #reused(track: Track, rows: Row[], t: number): boolean {
    if (track.y === null) return false;
    const aged = t - track.firstT > CARD_MAX_LIFETIME_SECONDS + EPS;
    const faded = t - track.lastT >= CARD_RELEASE_SECONDS - EPS;
    return rows.some((row) =>
      row.marker === track.marker && row.y !== null &&
      Math.abs(row.y - track.y!) <= CARD_SLOT_TOLERANCE &&
      row.hash !== null && track.hash !== null && row.hash !== track.hash &&
      (aged || faded)
    );
  }

  #assign(rows: Row[]): Map<number, number> {
    type Candidate = { row: number; track: number; score: number; dy: number };
    const candidates: Candidate[] = [];
    const occupied = (marker: string, y: number): boolean =>
      rows.some((row) =>
        row.marker === marker && row.y !== null &&
        Math.abs(row.y - y) <= CARD_SLOT_TOLERANCE
      );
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
        const shiftUp = Math.abs(track.y - row.y - FEED_CARD_PITCH) <=
            CARD_SLOT_TOLERANCE &&
          (hash || !occupied(track.marker, track.y));
        if (sameSlot || shiftUp) {
          candidates.push({ row: i, track: j, score: 2 + (hash ? 2 : 0), dy });
        }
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

  #emit(track: Track, sessionId: number | null): KillInfo {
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
      marker: "kill",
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
    this.#open = this.#open.filter((track) =>
      track.event
        // An emitted card can be re-read after an OCR gap; keep its identity
        // for the toast lifetime so the same physical card cannot re-count.
        ? t - track.firstT <= CARD_MAX_LIFETIME_SECONDS + EPS
        : t - track.lastT <= CARD_RELEASE_SECONDS + EPS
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
  }

  /**
   * Battle boundary: emitted identities survive (the same card may still be
   * visible), but unconfirmed pre-battle cards and external ids are dropped.
   */
  resetSession(): void {
    this.#open = this.#open.filter((track) => track.event !== null);
    this.#external.clear();
  }
}
