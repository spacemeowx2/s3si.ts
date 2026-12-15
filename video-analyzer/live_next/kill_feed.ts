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

/**
 * A new physical capsule is confirmed after two detections.
 *
 * Exported for `kernel/graph.ts`: the state chart is generated from these
 * constants, so the graph can never drift from the counter it describes.
 */
export const CARD_MIN_FRAMES = 2;
/** Detection may miss a frame or two; a real toast stays much longer. */
export const CARD_RELEASE_SECONDS = 0.75;
/** Same slot is the same capsule unless it was empty this long. */
export const CARD_SLOT_CONTINUITY_SECONDS = CARD_RELEASE_SECONDS;
/** A toast never lasts longer than this; a new card after it is a new kill. */
export const CARD_MAX_LIFETIME_SECONDS = 4.5;
/**
 * The HUD can hide the feed for a moment (death cam, special, transition) and
 * the capsule comes back unchanged.  Re-attach it when the ink patch matches;
 * a toast never outlives CARD_MAX_LIFETIME_SECONDS, so the track can wait that
 * long without risking a stale slot.
 */
const CARD_REACQUIRE_SECONDS = CARD_MAX_LIFETIME_SECONDS;
/** Ink-patch similarity that proves two detections are one physical capsule. */
export const CARD_CAPSULE_SIMILARITY = 0.8;
/**
 * A toast lives ~4.5 s.  Before then a new kill would push the old row up, so
 * a different patch in the same slot is detector jitter, never a replacement.
 */
export const CARD_REPLACE_MIN_AGE_SECONDS = 3.5;
/** The replacement's own frames must nearly match before the split is real. */
export const CARD_REPLACE_CONFIRM = 0.9;
/** One pitch is 65 px; a card may jitter up to ~0.45 pitch. */
const CARD_SLOT_TOLERANCE = FEED_CARD_PITCH * 0.45;
/** A queue shift is one pitch; allow only ~22 px of detector error. */
const CARD_SHIFT_TOLERANCE = 22;
/** A single frame may pull the track anchor at most this far. */
const CARD_Y_STEP = 6;
/** Guards 10 Hz timestamps such as 0.9 - 0.3 = 0.6000000001. */
const EPS = 1e-6;
/** Once a confident reading exists, prefer the longer stable spelling. */
const LABEL_CONFIDENCE_FLOOR = 0.85;

/** Maximum distinct ink views remembered per slot (initial + settled/jitter). */
const MAX_TRACK_FINGERPRINTS = 3;
/** Slide-in animation settles within the first second of a toast's lifetime. */
const CARD_SETTLE_WINDOW_SECONDS = 1.0;

type Label = { raw: string; confidence: number; hits: number };
type Kind = "unknown" | "kill" | "other";
type Track = {
  y: number;
  fingerprint: CardFingerprint;
  /** Non-destructive view set for this physical capsule (initial + settled
   * young-phase views), so slide-in settling and brief vertical jitter never
   * overwrite the capsule's true appearance. */
  fingerprints: CardFingerprint[];
  firstT: number;
  lastT: number;
  seen: number;
  kind: Kind;
  labels: Map<string, Label>;
  event: KillInfo | null;
  /** A different capsule seen in this slot, waiting for a second frame. */
  pending: CardFingerprint | null;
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

function isConfirmed(track: Track): boolean {
  return track.seen >= CARD_MIN_FRAMES || track.event !== null;
}

function trackSimilarity(card: PhysicalCard, track: Track): number {
  let best = cardSimilarity(card.fingerprint, track.fingerprint);
  for (const fp of track.fingerprints) {
    if (fp === track.fingerprint) continue;
    const sim = cardSimilarity(card.fingerprint, fp);
    if (sim > best) best = sim;
  }
  return best;
}

function rememberFingerprint(track: Track, fp: CardFingerprint): void {
  if (track.fingerprints.length >= MAX_TRACK_FINGERPRINTS) return;
  for (const existing of track.fingerprints) {
    if (cardSimilarity(fp, existing) >= CARD_CAPSULE_SIMILARITY) return;
  }
  track.fingerprints.push(fp);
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
      // time is not evidence of card disappearance; pause absence aging only
      // for confirmed tracks that were still active right before the gap.
      for (const track of this.#tracks) {
        if (
          isConfirmed(track) &&
          t - track.lastT <= CARD_RELEASE_SECONDS + EPS
        ) {
          track.lastT = t;
        }
      }
      return [];
    }
    this.#prune(t);
    const decoded = dedupeRows(rows);
    if (cards.length === 0 && decoded.length > 0) {
      // The capsule detector missed a frame but OCR still sees a row: pause
      // absence aging only for recently active tracks near a decoded OCR row
      // so newly-seen cards (seen=1, e.g. M6 1378 popo) stay continuous while
      // stale zombies (>0.75 s old) are never resurrected.
      for (const track of this.#tracks) {
        if (t - track.lastT > CARD_RELEASE_SECONDS + EPS) continue;
        if (
          decoded.some((row) =>
            row.y !== undefined &&
            Math.abs(track.y - row.y) <= CARD_SLOT_TOLERANCE
          )
        ) {
          track.lastT = t;
        }
      }
      this.#applyRows(decoded, t);
      return this.#emitReady(sessionId);
    }
    const { assigned, splits, held, heldTracks, converged } = this.#assign(
      cards,
      t,
    );
    const byTrack = new Map<number, number>();
    for (const [card, track] of assigned) byTrack.set(track, card);
    for (let j = 0; j < this.#tracks.length; j++) {
      const cardIndex = byTrack.get(j);
      if (cardIndex === undefined) {
        if (heldTracks.has(j)) this.#tracks[j].lastT = t;
        continue;
      }
      const card = cards[cardIndex];
      const track = this.#tracks[j];
      const delta = card.y - track.y;
      track.lastT = t;
      // Same-slot jitter is smoothed; a real queue shift snaps to the new row.
      const shifted = Math.abs(delta) > CARD_SLOT_TOLERANCE;
      track.y = shifted
        ? card.y
        : track.y + Math.max(-CARD_Y_STEP, Math.min(CARD_Y_STEP, delta));
      const sim = trackSimilarity(card, track);
      if (shifted) {
        track.fingerprint = card.fingerprint;
        track.fingerprints = [card.fingerprint];
      } else if (converged.has(j)) {
        // Record the settled/jittered view without discarding earlier views so
        // a brief box shift (e.g. en1 283.2) can never erase the settled ink.
        rememberFingerprint(track, card.fingerprint);
      } else if (sim >= CARD_SIMILARITY_MIN) {
        track.fingerprint = card.fingerprint;
      }
      track.pending = null;
      track.seen++;
    }
    // A second frame proved a different capsule replaced this slot.  The old
    // toast was pushed up one row by the queue; move it so the upper row still
    // re-attaches instead of being counted as another kill.
    for (const index of splits) {
      if (byTrack.has(index)) continue;
      const track = this.#tracks[index];
      track.pending = null;
      const topY = track.y - FEED_CARD_PITCH;
      const topTaken = this.#tracks.some((other, k) =>
        k !== index &&
        isConfirmed(other) &&
        Math.abs(other.y - topY) <= CARD_SLOT_TOLERANCE &&
        t - other.lastT <= CARD_RELEASE_SECONDS + EPS
      );
      if (!topTaken) track.y = topY;
    }
    for (let i = 0; i < cards.length; i++) {
      if (assigned.has(i) || held.has(i)) continue;
      this.#tracks.push({
        y: cards[i].y,
        fingerprint: cards[i].fingerprint,
        fingerprints: [cards[i].fingerprint],
        firstT: t,
        lastT: t,
        seen: 1,
        kind: "unknown",
        labels: new Map(),
        event: null,
        pending: null,
      });
    }

    const heldY: number[] = [];
    for (const index of held) heldY.push(cards[index].y);
    this.#applyRows(decoded, t, heldY);
    const events = this.#emitReady(sessionId);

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

  #applyRows(rows: FeedObservation[], t: number, heldY: number[] = []): void {
    for (const row of rows) {
      // A held card is a new capsule waiting for its second frame; its text
      // must not be folded into the old track's label.
      if (
        row.y !== undefined &&
        heldY.some((y) => Math.abs(y - row.y!) <= CARD_SLOT_TOLERANCE)
      ) continue;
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
  }

  #emitReady(sessionId: number | null): KillInfo[] {
    const events: KillInfo[] = [];
    for (const track of this.#tracks) {
      if (track.kind !== "kill" || track.event !== null) continue;
      if (track.seen < CARD_MIN_FRAMES) continue;
      events.push(this.#emit(track, sessionId));
    }
    return events;
  }

  #assign(
    cards: PhysicalCard[],
    t: number,
  ): {
    assigned: Map<number, number>;
    splits: Set<number>;
    held: Set<number>;
    heldTracks: Set<number>;
    converged: Set<number>;
  } {
    type Candidate = { card: number; track: number; score: number; dy: number };
    const candidates: Candidate[] = [];
    for (let i = 0; i < cards.length; i++) {
      for (let j = 0; j < this.#tracks.length; j++) {
        const card = cards[i];
        const track = this.#tracks[j];
        const dy = Math.abs(card.y - track.y);
        const sim = trackSimilarity(card, track);
        const gap = t - track.lastT;
        const topY = track.y - FEED_CARD_PITCH;
        const trackConfirmed = isConfirmed(track);
        const topTaken = this.#tracks.some((other, k) =>
          k !== j &&
          Math.abs(other.y - topY) <= CARD_SLOT_TOLERANCE &&
          t - other.lastT <= CARD_SLOT_CONTINUITY_SECONDS + EPS &&
          (isConfirmed(other) ||
            (!trackConfirmed &&
              trackSimilarity(card, other) >= CARD_CAPSULE_SIMILARITY))
        );
        // The same capsule was pushed one row up by a newer kill.
        if (
          !topTaken &&
          Math.abs(track.y - card.y - FEED_CARD_PITCH) <=
            CARD_SHIFT_TOLERANCE &&
          sim >= CARD_SIMILARITY_MIN
        ) {
          candidates.push({ card: i, track: j, score: 12 + sim, dy });
          continue;
        }
        if (dy > CARD_SLOT_TOLERANCE) continue;
        if (sim >= CARD_CAPSULE_SIMILARITY) {
          if (gap <= CARD_SLOT_CONTINUITY_SECONDS + EPS) {
            candidates.push({ card: i, track: j, score: 3 - dy / 1000, dy });
          } else if (
            gap <= CARD_REACQUIRE_SECONDS + EPS &&
            t - track.firstT <= CARD_MAX_LIFETIME_SECONDS + EPS
          ) {
            // The capsule stayed alive but the detector lost it (death cam or
            // brief occlusion).  Strong ink similarity proves it is the same
            // physical card even if it was seen only once before the gap.
            candidates.push({ card: i, track: j, score: 2 + sim, dy });
          }
        }
      }
    }
    candidates.sort((a, b) =>
      b.score - a.score || a.dy - b.dy || a.card - b.card ||
      a.track - b.track
    );
    const usedCards = new Set<number>();
    const usedTracks = new Set<number>();
    const assigned = new Map<number, number>();
    for (const item of candidates) {
      if (usedCards.has(item.card) || usedTracks.has(item.track)) continue;
      usedCards.add(item.card);
      usedTracks.add(item.track);
      assigned.set(item.card, item.track);
    }

    // Same slot, different ink: a new capsule took the slot.  One frame of a
    // different patch is a garbled read, not a new kill, so a replacement is
    // only accepted once a second frame agrees with it.  Until then the card
    // is held and creates no track.
    const splits = new Set<number>();
    const held = new Set<number>();
    const heldTracks = new Set<number>();
    const converged = new Set<number>();
    for (let i = 0; i < cards.length; i++) {
      if (usedCards.has(i)) continue;
      const card = cards[i];
      let best = -1;
      let bestConfirmed = false;
      let bestDy = Infinity;
      for (let j = 0; j < this.#tracks.length; j++) {
        if (usedTracks.has(j)) continue;
        const track = this.#tracks[j];
        // Only a continuously visible slot can be an in-place replacement; a
        // card after a real gap is a new capsule on its own.
        if (t - track.lastT > CARD_SLOT_CONTINUITY_SECONDS + EPS) continue;
        const dy = Math.abs(card.y - track.y);
        if (dy > CARD_SLOT_TOLERANCE) continue;
        const confirmed = isConfirmed(track);
        if (
          best < 0 ||
          (confirmed && !bestConfirmed) ||
          (confirmed === bestConfirmed && dy < bestDy)
        ) {
          best = j;
          bestConfirmed = confirmed;
          bestDy = dy;
        }
      }
      if (best < 0) continue;
      const track = this.#tracks[best];
      usedTracks.add(best);
      // The old toast is still inside its lifetime: a new kill would shift it
      // up, so a different patch here is slide-in settling or detector jitter.
      // Never split a young capsule; refresh recency while held, and during the
      // initial slide-in settle window (<= 1.0 s), once two frames agree on the
      // settled patch, append that view to `fingerprints` (without discarding
      // earlier views) so slide-in settling neither times out at 0.75 s nor
      // false-splits at 3.5 s, while late jitter (> 1.0 s) cannot corrupt the
      // track or pre-arm `pending`.
      if (t - track.firstT < CARD_REPLACE_MIN_AGE_SECONDS) {
        if (t - track.firstT <= CARD_SETTLE_WINDOW_SECONDS + EPS) {
          if (
            track.pending &&
            cardSimilarity(card.fingerprint, track.pending) >=
              CARD_CAPSULE_SIMILARITY
          ) {
            assigned.set(i, best);
            converged.add(best);
            continue;
          }
          track.pending = card.fingerprint;
        }
        held.add(i);
        heldTracks.add(best);
        continue;
      }
      // An unconfirmed singleton track can never trigger an in-place split.
      if (!isConfirmed(track)) continue;
      // The ink changed.  A second frame with the same new ink confirms that
      // this is a replacement capsule, not a garbled read of the old one.
      if (
        track.pending &&
        cardSimilarity(card.fingerprint, track.pending) >=
          CARD_REPLACE_CONFIRM
      ) {
        splits.add(best);
        continue;
      }
      track.pending = card.fingerprint;
      held.add(i);
      heldTracks.add(best);
    }
    return { assigned, splits, held, heldTracks, converged };
  }

  #nearest(y: number | undefined, t: number): Track | null {
    if (y === undefined) return null;
    let best: Track | null = null;
    let bestCurrent = false;
    let bestConfirmed = false;
    let bestDy = Infinity;
    for (const track of this.#tracks) {
      if (t - track.lastT > CARD_REACQUIRE_SECONDS + EPS) continue;
      const dy = Math.abs(track.y - y);
      if (dy > CARD_SLOT_TOLERANCE) continue;
      const current = track.lastT === t;
      const confirmed = isConfirmed(track);
      if (
        !best ||
        (current && !bestCurrent) ||
        (current === bestCurrent && confirmed && !bestConfirmed) ||
        (current === bestCurrent && confirmed === bestConfirmed && dy < bestDy)
      ) {
        best = track;
        bestCurrent = current;
        bestConfirmed = confirmed;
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
    // A physical track is released only by a real disappearance.  Keeping
    // CARD_REACQUIRE_SECONDS lets a capsule seen once before a brief occlusion
    // re-acquire when the same ink returns (e.g. jp3 48.8 -> 51.1), while
    // unconfirmed singletons are separately barred from blocking topTaken,
    // triggering in-place splits, or being kept alive by rows-only frames.
    this.#tracks = this.#tracks.filter((track) =>
      t - track.lastT <= CARD_REACQUIRE_SECONDS + EPS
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
