/**
 * Pure pieces of `deno task live:trace`.
 *
 * The CLI decodes a short recording window and asks one question per frame:
 * "which physical feed capsule is this, and did the tracker see it as new?"
 * Everything here is deterministic and ORT-free so the argument parsing,
 * card matching and table format are unit tested without a video or model.
 *
 * The tracker intentionally mirrors the live `FeedTracker` cheap signals:
 *
 *   - a capsule within 14 px of its previous centre is the same card;
 *   - a capsule one `FEED_CARD_PITCH` above the old slot is that card being
 *     pushed up by a new row underneath;
 *   - the same physical card re-appearing within 2.5 s at the same slot is a
 *     *reappear*, not a new kill (this is the duplicate-count failure mode).
 *
 * It does not OCR. `sim` is a coarse bright-ink signature similarity, which is
 * enough to prove "same card / different card" in a 10-second investigation.
 */
import { FEED_CARD_PITCH, type FeedCard } from "./feed_cards.ts";

export interface TraceOptions {
  video: string;
  /** Source seconds, inclusive. */
  start: number;
  /** Source seconds, exclusive. */
  end: number;
  fps: number;
  offset?: { dx: number; dy: number };
  json: boolean;
}

export interface TraceCard {
  y1: number;
  y2: number;
  yc: number;
  x1: number;
  x2: number;
  textX1: number;
  /** 24x6 bright-ink bitmap of the dynamic text ROI. */
  signature: readonly number[];
}

export type TraceEvent =
  | "appear"
  | "same"
  | "shift_up"
  | "reappear"
  | "vanish";

export interface TraceRow {
  t: number;
  y1: number;
  y2: number;
  yc: number;
  x1: number;
  x2: number;
  textX1: number;
  sim: number | null;
  trackId: number;
  event: TraceEvent;
}

/** Any BGR24 image: the feed crop in the live path, a buffer in tests. */
export interface TraceFrame {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export const SIGNATURE_COLS = 24;
export const SIGNATURE_ROWS = 6;
/** Same-slot tolerance; one HUD jitter frame stays the same capsule. */
export const SAME_SLOT_PX = 14;
/** Same-card window; matches `REPEAT_EMIT_WINDOW_SECONDS` in temporal.ts. */
export const REPEAT_WINDOW_SECONDS = 2.5;

function lumaAt(frame: TraceFrame, x: number, y: number): number {
  const i = (y * frame.width + x) * 3;
  return (frame.data[i] + frame.data[i + 1] + frame.data[i + 2]) / 3;
}

/**
 * Coarse bright-ink bitmap of the card's dynamic text ROI.
 *
 * Sampling a fixed grid instead of hashing every pixel keeps the trace cheap
 * and makes small sub-pixel detector jitter irrelevant.
 */
export function cardSignature(
  frame: TraceFrame,
  card: Pick<FeedCard, "y1" | "y2" | "textX1" | "x2">,
): number[] {
  const x1 = Math.max(0, Math.round(card.textX1));
  const x2 = Math.min(frame.width, Math.round(card.x2));
  const y1 = Math.max(0, Math.round(card.y1) + 8);
  const y2 = Math.min(frame.height, Math.round(card.y2) - 8);
  const bits: number[] = [];
  const width = Math.max(1, x2 - x1);
  const height = Math.max(1, y2 - y1);
  for (let row = 0; row < SIGNATURE_ROWS; row++) {
    const sy1 = y1 + Math.floor((row * height) / SIGNATURE_ROWS);
    const sy2 = y1 + Math.floor(((row + 1) * height) / SIGNATURE_ROWS);
    for (let col = 0; col < SIGNATURE_COLS; col++) {
      const sx1 = x1 + Math.floor((col * width) / SIGNATURE_COLS);
      const sx2 = x1 + Math.floor(((col + 1) * width) / SIGNATURE_COLS);
      let bright = 0;
      let total = 0;
      for (let y = sy1; y < Math.max(sy1 + 1, sy2); y++) {
        for (let x = sx1; x < Math.max(sx1 + 1, sx2); x++) {
          total++;
          if (lumaAt(frame, x, y) >= 205) bright++;
        }
      }
      bits.push(total > 0 && bright / total >= 0.08 ? 1 : 0);
    }
  }
  return bits;
}

/** Jaccard similarity of two bright-ink bitmaps, rounded to 3 decimals. */
export function signatureSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 1;
  let both = 0;
  let either = 0;
  for (let i = 0; i < n; i++) {
    const left = a[i] ? 1 : 0;
    const right = b[i] ? 1 : 0;
    if (left && right) both++;
    if (left || right) either++;
  }
  if (either === 0) return 1;
  return Math.round((both / either) * 1000) / 1000;
}

interface Track {
  id: number;
  yc: number;
  signature: readonly number[];
  lastT: number;
}

interface RecentTrack extends Track {
  vanishedT: number;
}

type MatchKind = "same" | "shift_up";

interface Candidate {
  track: number;
  card: number;
  kind: MatchKind;
  score: number;
}

/**
 * Frame-to-frame physical card tracker used by the trace table.
 *
 * `trackId` is stable for the visible lifetime of one capsule; the `event`
 * column distinguishes a genuinely new card (`appear`) from the same slot
 * being re-observed after a gap (`reappear`), which is how duplicate kills are
 * minted when the dedupe window is wrong.
 */
export class CardTrace {
  #tracks: Track[] = [];
  #recent: RecentTrack[] = [];
  #nextId = 1;

  update(t: number, cards: readonly TraceCard[]): TraceRow[] {
    this.#recent = this.#recent.filter((track) =>
      t - track.vanishedT <= REPEAT_WINDOW_SECONDS
    );

    // A track still visible at its own slot cannot be the card that shifted up
    // for a new row: cards only move one pitch when the old slot went empty.
    const sameSlotSeen = new Set<number>();
    for (let ti = 0; ti < this.#tracks.length; ti++) {
      const track = this.#tracks[ti];
      if (
        cards.some((card) => Math.abs(card.yc - track.yc) <= SAME_SLOT_PX)
      ) {
        sameSlotSeen.add(ti);
      }
    }

    const candidates: Candidate[] = [];
    for (let ti = 0; ti < this.#tracks.length; ti++) {
      const track = this.#tracks[ti];
      for (let ci = 0; ci < cards.length; ci++) {
        const card = cards[ci];
        // A capsule whose bright-ink patch changed this much is a replacement
        // card at the same slot, not the same physical card: the live
        // FeedTracker needs two readings before promoting such a name, and the
        // trace should show the replacement as `appear` so a duplicate count
        // is visible.
        const sim = signatureSimilarity(track.signature, card.signature);
        if (sim < 0.35) continue;
        const dy = card.yc - track.yc;
        if (Math.abs(dy) <= SAME_SLOT_PX) {
          candidates.push({
            track: ti,
            card: ci,
            kind: "same",
            score: Math.abs(dy),
          });
        } else if (
          !sameSlotSeen.has(ti) &&
          Math.abs(dy + FEED_CARD_PITCH) <= SAME_SLOT_PX
        ) {
          candidates.push({
            track: ti,
            card: ci,
            kind: "shift_up",
            score: Math.abs(dy + FEED_CARD_PITCH) + SAME_SLOT_PX,
          });
        }
      }
    }
    candidates.sort((a, b) =>
      a.score - b.score || a.card - b.card || a.track - b.track
    );

    const usedTracks = new Set<number>();
    const usedCards = new Set<number>();
    const assignment = new Map<number, Candidate>();
    for (const candidate of candidates) {
      if (usedTracks.has(candidate.track) || usedCards.has(candidate.card)) {
        continue;
      }
      usedTracks.add(candidate.track);
      usedCards.add(candidate.card);
      assignment.set(candidate.card, candidate);
    }

    const rows: TraceRow[] = [];
    const nextTracks: Track[] = [];
    for (let ci = 0; ci < cards.length; ci++) {
      const card = cards[ci];
      const match = assignment.get(ci);
      if (match) {
        const track = this.#tracks[match.track];
        rows.push({
          t,
          ...geometry(card),
          sim: signatureSimilarity(track.signature, card.signature),
          trackId: track.id,
          event: match.kind,
        });
        nextTracks.push({
          id: track.id,
          yc: card.yc,
          signature: card.signature,
          lastT: t,
        });
        continue;
      }

      const recent = this.#matchingRecent(card);
      if (recent) {
        this.#recent = this.#recent.filter((track) => track !== recent);
        rows.push({
          t,
          ...geometry(card),
          sim: signatureSimilarity(recent.signature, card.signature),
          trackId: recent.id,
          event: "reappear",
        });
        maybeRenameTrack(recent, card, t);
        nextTracks.push({
          id: recent.id,
          yc: card.yc,
          signature: card.signature,
          lastT: t,
        });
        continue;
      }

      const track: Track = {
        id: this.#nextId++,
        yc: card.yc,
        signature: card.signature,
        lastT: t,
      };
      rows.push({
        t,
        ...geometry(card),
        sim: null,
        trackId: track.id,
        event: "appear",
      });
      nextTracks.push(track);
    }

    for (let ti = 0; ti < this.#tracks.length; ti++) {
      if (usedTracks.has(ti)) continue;
      const track = this.#tracks[ti];
      rows.push({
        t,
        y1: 0,
        y2: 0,
        yc: track.yc,
        x1: 0,
        x2: 0,
        textX1: 0,
        sim: null,
        trackId: track.id,
        event: "vanish",
      });
      this.#recent.push({ ...track, vanishedT: t });
    }

    this.#tracks = nextTracks;
    rows.sort((a, b) => a.yc - b.yc || a.trackId - b.trackId);
    return rows;
  }

  #matchingRecent(card: TraceCard): RecentTrack | undefined {
    let best: RecentTrack | undefined;
    let bestSim = 0;
    for (const track of this.#recent) {
      if (Math.abs(card.yc - track.yc) > SAME_SLOT_PX) continue;
      const sim = signatureSimilarity(track.signature, card.signature);
      if (sim < 0.5) continue;
      if (!best || sim > bestSim) {
        best = track;
        bestSim = sim;
      }
    }
    return best;
  }
}

function maybeRenameTrack(
  track: RecentTrack,
  card: TraceCard,
  t: number,
): void {
  track.yc = card.yc;
  track.signature = card.signature;
  track.lastT = t;
  track.vanishedT = t;
}

function geometry(card: TraceCard) {
  return {
    y1: card.y1,
    y2: card.y2,
    yc: card.yc,
    x1: card.x1,
    x2: card.x2,
    textX1: card.textX1,
  };
}

/** Parse `294..297` (or fractional `294.5..297.2`). */
export function parseTraceRange(raw: string): { start: number; end: number } {
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)\s*$/.exec(
    raw,
  );
  if (!match) {
    throw new Error(`--range expects <start>..<end>, got "${raw}"`);
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new Error(`--range has a non-finite bound: "${raw}"`);
  }
  if (start < 0) throw new Error(`--range start must be >= 0, got ${start}`);
  if (end <= start) {
    throw new Error(
      `--range end (${end}) must be greater than start (${start})`,
    );
  }
  return { start, end };
}

function parseOffset(raw: string): { dx: number; dy: number } {
  const parts = raw.split(",").map((part) => Number(part.trim()));
  if (parts.length !== 2 || !parts.every((part) => Number.isFinite(part))) {
    throw new Error(`--offset expects <dx>,<dy>, got "${raw}"`);
  }
  return { dx: Math.round(parts[0]), dy: Math.round(parts[1]) };
}

export function parseTraceArgs(argv: readonly string[]): TraceOptions {
  const flags = new Map<string, string | true>();
  const booleanFlags = new Set(["--json"]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    if (booleanFlags.has(key)) {
      flags.set(key, true);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`missing value for ${key}`);
    }
    flags.set(key, value);
    i++;
  }
  const stringValue = (key: string): string | undefined => {
    const value = flags.get(key);
    return typeof value === "string" ? value : undefined;
  };
  const video = stringValue("--video");
  if (!video) {
    throw new Error(
      "usage: live_trace.ts --video <path> --range <start>..<end>",
    );
  }
  const range = stringValue("--range");
  if (!range) throw new Error("--range is required, e.g. --range 294..297");
  const { start, end } = parseTraceRange(range);
  const fpsRaw = stringValue("--fps");
  const fps = fpsRaw === undefined ? 10 : Number(fpsRaw);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error(`--fps must be a positive number, got "${fpsRaw}"`);
  }
  const offsetRaw = stringValue("--offset");
  return {
    video,
    start,
    end,
    fps,
    offset: offsetRaw ? parseOffset(offsetRaw) : undefined,
    json: flags.has("--json"),
  };
}

const COLUMNS = [
  { key: "t", width: 6 },
  { key: "y1", width: 5 },
  { key: "y2", width: 5 },
  { key: "yc", width: 5 },
  { key: "x1", width: 5 },
  { key: "x2", width: 5 },
  { key: "textX1", width: 6 },
  { key: "sim", width: 5 },
  { key: "track", width: 5 },
  { key: "event", width: 9 },
] as const;

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padStart(width);
}

function formatRow(row: TraceRow): string {
  const cells: Record<(typeof COLUMNS)[number]["key"], string> = {
    t: row.t.toFixed(2),
    y1: String(Math.round(row.y1)),
    y2: String(Math.round(row.y2)),
    yc: String(Math.round(row.yc)),
    x1: String(Math.round(row.x1)),
    x2: String(Math.round(row.x2)),
    textX1: String(Math.round(row.textX1)),
    sim: row.sim === null ? "-" : row.sim.toFixed(2),
    track: String(row.trackId),
    event: row.event,
  };
  return COLUMNS.map((column) => pad(cells[column.key], column.width)).join(
    "  ",
  );
}

/**
 * Render the aligned per-frame table.
 *
 * A `vanish` row keeps the last centre but zeroes the geometry, so a missing
 * capsule is obvious instead of looking like a card at y=0.
 */
export function formatTraceTable(rows: readonly TraceRow[]): string {
  const header = COLUMNS.map((column) =>
    pad(
      column.key === "track" ? "track" : column.key,
      column.width,
    )
  ).join("  ");
  const rule = COLUMNS.map((column) => "-".repeat(column.width)).join("  ");
  return [header, rule, ...rows.map(formatRow)].join("\n");
}
