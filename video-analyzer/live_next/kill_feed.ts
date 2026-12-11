/**
 * Physical kill-feed counting and OCR label enrichment.
 *
 * The visual capsule is the event identity.  `feed_cards.ts` detects the
 * capsules and gives each one a card-relative perceptual fingerprint; this
 * module owns their lifecycle (appear, persist, shift up, disappear).  OCR
 * only attaches a category vote (`kill` / `assist` / `death`) and a victim
 * label to an existing physical track.  A dropped OCR frame, a changed
 * spelling, or a 17 px jitter can never create or split a kill.
 */

import {
  CARD_SIMILARITY_MIN,
  type CardFingerprint,
  cardSimilarity,
  FEED_CARD_PITCH,
} from "./feed_cards.ts";
import { normalizeName } from "./text.ts";

export type FeedObservation = {
  marker?: string | null;
  victim?: string | null;
  /** Raw row identity; label folding only. */
  key?: string | null;
  confidence?: number;
  /** Vertical centre inside the feed crop. */
  y?: number;
};

/** One detected physical capsule; lifecycle is driven by these only. */
export type PhysicalCard = {
  y: number;
  fingerprint: CardFingerprint;
};

export type EventSource = "card" | "yolo" | "enemy_death";

/** Unified external physical/causal event input. */
export type EventInput = {
  source: EventSource;
  id?: string | number;
  marker?: string | null;
  victim?: string | null;
  confidence?: number;
  y?: number;
};

export type KillInfo = {
  id: number;
  t: number;
  marker: string;
  victim: string | null;
  confidence: number;
  session_id: number | null;
};

/** A new physical capsule is confirmed after two detections. */
const CARD_MIN_FRAMES = 2;
/** Detection may miss a frame or two; a real toast stays much longer. */
const CARD_RELEASE_SECONDS = 0.75;
/** Same slot is the same capsule unless it was empty this long. */
const CARD_SLOT_CONTINUITY_SECONDS = 0.6;
/** A toast never lasts longer than this; force a new track after it. */
const CARD_MAX_LIFETIME_SECONDS = 4.5;
/** One pitch is 65 px; a card may jitter up to 3/4 of a pitch. */
const CARD_SLOT_TOLERANCE = FEED_CARD_PITCH * 0.75;
/** Guards 10 Hz timestamps such as 0.9 - 0.3 = 0.6000000001. */
const EPS = 1e-6;
/** Once a confident reading exists, prefer the longer stable spelling. */
const LABEL_CONFIDENCE_FLOOR = 0.85;

type Label = { raw: string; confidence: number; hits: number };
type Kind = "unknown" | "kill" | "other";
type Track = {
  y: number;
  fingerprint: CardFingerprint;
  firstT: number;
  lastT: number;
  seen: number;
  kind: Kind;
  labels: Map<string, Label>;
  event: KillInfo | null;
};
type External = {
  firstT: number;
  lastT: number;
  labels: Map<string, Label>;
  event: KillInfo;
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

/** Highest confidence, then longest stable spelling, then most readings. */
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

/** Collapse duplicate OCR rows for the same physical slot. */
function dedupeRows(rows: FeedObservation[]): FeedObservation[] {
  const out: FeedObservation[] = [];
  for (const row of rows) {
    if (!row.marker) continue;
    const seen = out.find((other) =>
      other.y !== undefined && row.y !== undefined &&
      Math.abs(other.y - row.y) <= CARD_SLOT_TOLERANCE
    );
    if (!seen) {
      out.push({ ...row });
      continue;
    }
    const longer = [...(row.victim ?? "")].length -
      [...(seen.victim ?? "")].length;
    if (
      (row.confidence ?? 1) > (seen.confidence ?? 1) ||
      ((row.confidence ?? 1) === (seen.confidence ?? 1) && longer > 0)
    ) {
      seen.victim = row.victim;
      seen.confidence = row.confidence;
    }
  }
  return out;
}

export class KillFeedCounter {
  #tracks: Track[] = [];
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
    cards: PhysicalCard[],
    rows: FeedObservation[],
    inputs: EventInput[],
    t: number,
    sessionId: number | null,
    observed = true,
  ): KillInfo[] {
    if (!observed) {
      // HUD/feed can be temporarily unobservable (death cam, menu blip).  That
      // time is not evidence of card disappearance; pause absence aging.
      for (const track of this.#tracks) track.lastT = t;
      return [];
    }
    this.#prune(t);
    const assigned = this.#assign(cards, t);
    const byTrack = new Map<number, number>();
    for (const [card, track] of assigned) byTrack.set(track, card);
    for (let j = 0; j < this.#tracks.length; j++) {
      const cardIndex = byTrack.get(j);
      if (cardIndex === undefined) continue;
      const card = cards[cardIndex];
      const track = this.#tracks[j];
      track.lastT = t;
      track.y = card.y;
      track.fingerprint = card.fingerprint;
      track.seen++;
    }
    for (let i = 0; i < cards.length; i++) {
      if (assigned.has(i)) continue;
      this.#tracks.push({
        y: cards[i].y,
        fingerprint: cards[i].fingerprint,
        firstT: t,
        lastT: t,
        seen: 1,
        kind: "unknown",
        labels: new Map(),
        event: null,
      });
    }

    for (const row of dedupeRows(rows)) {
      const track = this.#nearest(row.y, t);
      if (!track) continue;
      if (row.marker === "kill") {
        // A kill reading is sticky for this physical track's lifetime.
        track.kind = "kill";
      } else if (track.kind !== "kill") {
        track.kind = "other";
      }
      readLabel(track.labels, row.victim, row.confidence ?? 1);
      if (track.event) this.#refresh(track.event, track.labels);
    }

    const events: KillInfo[] = [];
    for (const track of this.#tracks) {
      if (track.kind !== "kill" || track.event !== null) continue;
      if (track.seen < CARD_MIN_FRAMES) continue;
      events.push(this.#emit(track, sessionId));
    }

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

  #assign(cards: PhysicalCard[], t: number): Map<number, number> {
    type Candidate = { card: number; track: number; score: number; dy: number };
    const candidates: Candidate[] = [];
    for (let i = 0; i < cards.length; i++) {
      for (let j = 0; j < this.#tracks.length; j++) {
        const card = cards[i];
        const track = this.#tracks[j];
        const dy = Math.abs(card.y - track.y);
        const sim = cardSimilarity(card.fingerprint, track.fingerprint);
        const gap = t - track.lastT;
        const sameSlot = dy <= CARD_SLOT_TOLERANCE &&
          gap <= CARD_SLOT_CONTINUITY_SECONDS + EPS;
        const topY = track.y - FEED_CARD_PITCH;
        const topTaken = this.#tracks.some((other, k) =>
          k !== j && other.y !== null &&
          Math.abs(other.y - topY) <= CARD_SLOT_TOLERANCE &&
          t - other.lastT <= CARD_SLOT_CONTINUITY_SECONDS + EPS
        );
        const shiftUp = !topTaken &&
          Math.abs(track.y - card.y - FEED_CARD_PITCH) <=
            CARD_SLOT_TOLERANCE &&
          sim >= CARD_SIMILARITY_MIN;
        if (!sameSlot && !shiftUp) continue;
        candidates.push({
          card: i,
          track: j,
          // Slot continuity is the strongest physical signal; a high-similarity
          // shift-up wins when the old card was pushed to the upper row.
          score: shiftUp ? 12 + sim : 3 - dy / 1000,
          dy,
        });
      }
    }
    candidates.sort((a, b) =>
      b.score - a.score || a.dy - b.dy || a.card - b.card ||
      a.track - b.track
    );
    const usedCards = new Set<number>();
    const usedTracks = new Set<number>();
    const assignment = new Map<number, number>();
    for (const item of candidates) {
      if (usedCards.has(item.card) || usedTracks.has(item.track)) continue;
      usedCards.add(item.card);
      usedTracks.add(item.track);
      assignment.set(item.card, item.track);
    }
    return assignment;
  }

  #nearest(y: number | undefined, t: number): Track | null {
    if (y === undefined) return null;
    let best: Track | null = null;
    let bestCurrent = false;
    let bestDy = Infinity;
    for (const track of this.#tracks) {
      if (t - track.lastT > CARD_RELEASE_SECONDS + EPS) continue;
      const dy = Math.abs(track.y - y);
      if (dy > CARD_SLOT_TOLERANCE) continue;
      const current = track.lastT === t;
      if (current && !bestCurrent) {
        best = track;
        bestCurrent = true;
        bestDy = dy;
        continue;
      }
      if (current === bestCurrent && dy < bestDy) {
        best = track;
        bestDy = dy;
      }
    }
    return best;
  }

  #emit(track: Track, sessionId: number | null): KillInfo {
    const label = bestLabel(track.labels);
    const event: KillInfo = {
      id: this.#nextId++,
      t: track.firstT,
      marker: "kill",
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
    // A physical track is released only by an actual disappearance.  A toast
    // that stays on screen longer than the nominal lifetime must not be
    // deleted and re-created (that re-counts the same capsule).
    this.#tracks = this.#tracks.filter((track) =>
      t - track.lastT <= CARD_RELEASE_SECONDS + EPS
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
    this.#tracks = [];
    this.#external.clear();
  }

  /** Battle boundary: confirmed tracks survive so a visible card is not re-counted. */
  resetSession(): void {
    this.#tracks = this.#tracks.filter((track) => track.event !== null);
    this.#external.clear();
  }
}
