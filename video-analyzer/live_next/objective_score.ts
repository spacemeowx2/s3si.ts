/**
 * Ranked (Anarchy / X Battle) objective score reader.
 *
 * Splatoon 3 paints both teams' remaining objective counters under the battle
 * timer.  The two plates are native 1920x1080 HUD elements, so this module
 * crops a normalised region (see `OBJECTIVE_BOX`), reads the two counter bands
 * with the shared PP-OCRv5 line head, and segments the optional `+N` pills.
 *
 * The reader is deliberately conservative: a raw frame may be misread during
 * ink splashes, bloom or a HUD animation, so `ObjectiveScoreTracker` enforces
 * the physical contract of a ranked battle - both counters only move from 100
 * down to 0 inside one battle - and requires a second agreeing frame before a
 * new value is published.  Turf War, the lobby, the X-map, the result screen
 * and any unreadable frame return `null` or hold the last confirmed score
 * instead of inventing a number.
 */

import { Crop, normalizeDigits } from "./ocr.ts";
import type { ModeHint } from "./mode_hint.ts";

/** Which ranked mode the objective plates belong to, when it can be told. */
export type ObjectiveMode =
  | "zones"
  | "tower"
  | "rainmaker"
  | "clam"
  | "unknown";

/**
 * Normalised objective HUD region in the reference 1920x1080 frame.
 *
 * The plates, the mode icon and the optional `+N` penalty pills all live here.
 * Fractions (not pixel constants) keep the crop valid for any capture that
 * ffmpeg normalises to 1920x1080.
 */
export const OBJECTIVE_BOX = {
  x1: 0.359375, // ~690 px
  y1: 0.092593, // ~100 px
  x2: 0.651042, // ~1250 px
  y2: 0.314815, // ~340 px
} as const;

/** Objective crop geometry the camera filter graph must produce. */
export function objectiveCropSize(): { width: number; height: number } {
  return {
    width: Math.round((OBJECTIVE_BOX.x2 - OBJECTIVE_BOX.x1) * 1920),
    height: Math.round((OBJECTIVE_BOX.y2 - OBJECTIVE_BOX.y1) * 1080),
  };
}

/** Published objective counters. `myLead = enemyRemaining - myRemaining`. */
export type ObjectiveState = {
  myRemaining: number;
  enemyRemaining: number;
  myPenalty?: number;
  enemyPenalty?: number;
  myLead: number;
  mode?: ObjectiveMode;
};

/** One frame's decoded counters before temporal debouncing. */
export type ObjectiveRaw = {
  myRemaining: number;
  enemyRemaining: number;
  myPenalty?: number;
  enemyPenalty?: number;
  mode?: ObjectiveMode;
  /** Minimum digit softmax confidence of the two counters. */
  confidence: number;
};

/**
 * Recognize a tight row crop (the game's PP-OCRv5 line recognizer).
 *
 * The tiny timer digit model is fine on the timer plate but confuses the much
 * larger objective glyphs (99 read as 88), so the objective path uses the line
 * recognizer already loaded for the kill feed.  A ~90x50 row costs ~3-8 ms.
 */
export type LineRecognizer = (
  crop: Crop,
) => Promise<{ text: string; confidence: number } | null>;

type BoxFraction = { x1: number; y1: number; x2: number; y2: number };
/** HUD offset in reference 1920x1080 pixels (auto-layout delta). */
export type ObjectiveOffset = { dx: number; dy: number };

/**
 * Sub-regions relative to the objective crop.  The numbers sit in the lower
 * half of each plate; the `+N` pill sits under the plate.  Keeping these
 * relative to the crop means a future crop margin change cannot desynchronise
 * the segmentation.
 */
const REL = {
  mainLeft: { x1: 0.193, y1: 0.2125, x2: 0.3875, y2: 0.4542 },
  mainRight: { x1: 0.593, y1: 0.2125, x2: 0.8, y2: 0.4542 },
  // Some ranked HUDs (the leaf/clam plates) sit ~60 px lower; retry here when
  // the standard band is empty instead of guessing a single fixed offset.
  mainLeftLow: { x1: 0.14, y1: 0.47, x2: 0.38, y2: 0.63 },
  mainRightLow: { x1: 0.52, y1: 0.47, x2: 0.76, y2: 0.63 },
  penaltyLeft: { x1: 0.211, y1: 0.458, x2: 0.4196, y2: 0.729 },
  penaltyRight: { x1: 0.5625, y1: 0.458, x2: 0.7946, y2: 0.729 },
  icon: { x1: 0.375, y1: 0.1458, x2: 0.5714, y2: 0.4792 },
} as const satisfies Record<string, BoxFraction>;

/** Main counters are ~40 px tall in the 1080p reference; the penalty row ~27. */
const MAIN_GLYPH = { minH: 29, maxH: 52, minW: 6, maxW: 36 } as const;
const PENALTY_GLYPH = { minH: 20, maxH: 36, minW: 5, maxW: 30 } as const;

const MAIN_CONFIDENCE = 0.78;
const PENALTY_CONFIDENCE = 0.8;

/** Match the white ring + arms of the Tower Control anchor HUD glyph. */
const TOWER_TEMPLATE: readonly string[] = [
  ".......###......",
  "......#####.....",
  ".....###.##.....",
  "......#####.....",
  "......####......",
  "......#####.....",
  "#.....#####....#",
  "###....##.....##",
  "####...##....###",
  "####...###..####",
  "####..####..####",
  "..#############.",
  "...#####..####..",
  "..#############.",
  "...###########..",
  "....#########...",
];

type Component = { x: number; y: number; w: number; h: number; area: number };

type RowCandidate = {
  comps: Component[];
  x1: number;
  y1: number;
  w: number;
  h: number;
};

type GlyphLimits = {
  minH: number;
  maxH: number;
  minW: number;
  maxW: number;
};

type SubPlane = {
  gray: Uint8Array;
  width: number;
  height: number;
  x: number;
  y: number;
};

/** BGR luma plane, matching Crop.gray() but without allocating a Crop. */
export function lumaPlane(
  data: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < out.length; i += 3, p++) {
    out[p] = (299 * data[i + 2] + 587 * data[i + 1] + 114 * data[i] + 500) /
        1000 |
      0;
  }
  return out;
}

/** Otsu threshold of an 8-bit plane; clamped to a sane bright-text range. */
export function otsuThreshold(gray: Uint8Array): number {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let weightB = 0;
  let best = 0;
  let threshold = 140;
  for (let i = 0; i < 256; i++) {
    weightB += hist[i];
    if (weightB === 0) continue;
    const weightF = total - weightB;
    if (weightF === 0) break;
    sumB += i * hist[i];
    const meanB = sumB / weightB;
    const meanF = (sum - sumB) / weightF;
    const between = weightB * weightF * (meanB - meanF) * (meanB - meanF);
    if (between > best) {
      best = between;
      threshold = i;
    }
  }
  return Math.max(90, Math.min(235, threshold));
}

function connectedComponents(
  mask: Uint8Array,
  width: number,
  height: number,
): Component[] {
  const seen = new Uint8Array(mask.length);
  const stack: number[] = [];
  const out: Component[] = [];
  for (let y0 = 0; y0 < height; y0++) {
    for (let x0 = 0; x0 < width; x0++) {
      const start = y0 * width + x0;
      if (!mask[start] || seen[start]) continue;
      let minX = x0;
      let maxX = x0;
      let minY = y0;
      let maxY = y0;
      let area = 0;
      seen[start] = 1;
      stack.push(start);
      while (stack.length) {
        const index = stack.pop()!;
        const y = (index / width) | 0;
        const x = index - y * width;
        area++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        const up = index - width;
        if (y > 0 && mask[up] && !seen[up]) {
          seen[up] = 1;
          stack.push(up);
        }
        const down = index + width;
        if (y + 1 < height && mask[down] && !seen[down]) {
          seen[down] = 1;
          stack.push(down);
        }
        if (x > 0 && mask[index - 1] && !seen[index - 1]) {
          seen[index - 1] = 1;
          stack.push(index - 1);
        }
        if (x + 1 < width && mask[index + 1] && !seen[index + 1]) {
          seen[index + 1] = 1;
          stack.push(index + 1);
        }
      }
      out.push({
        x: minX,
        y: minY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
        area,
      });
    }
  }
  return out;
}

/**
 * Find 1-3 glyph rows inside a sub-ROI.
 *
 * Ink, bloom and the rounded plate edge all produce bright blobs; the row
 * shape (similar heights, shared baseline, tight horizontal gaps) is what
 * separates a real counter from background noise.
 */
export function digitRows(
  gray: Uint8Array,
  width: number,
  height: number,
  limits: GlyphLimits = MAIN_GLYPH,
): RowCandidate[] {
  const threshold = otsuThreshold(gray);
  const mask = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) mask[i] = gray[i] >= threshold ? 1 : 0;
  const comps = connectedComponents(mask, width, height).filter((c) =>
    c.h >= limits.minH && c.h <= limits.maxH &&
    c.w >= limits.minW && c.w <= limits.maxW &&
    c.h >= c.w * 1.05 &&
    c.area >= Math.max(60, 0.22 * c.w * c.h)
  );
  comps.sort((a, b) => a.x - b.x);

  const groups: Component[][] = [];
  for (const comp of comps) {
    let placed = false;
    for (const group of groups) {
      if (group.length >= 3) continue;
      const last = group[group.length - 1];
      const overlap = Math.min(last.y + last.h, comp.y + comp.h) -
        Math.max(last.y, comp.y);
      const minH = Math.min(last.h, comp.h);
      const gap = comp.x - (last.x + last.w);
      if (overlap >= minH * 0.55 && gap >= -2 && gap <= minH * 0.5) {
        group.push(comp);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([comp]);
  }

  const rows: RowCandidate[] = [];
  for (const group of groups) {
    const heights = group.map((c) => c.h).sort((a, b) => a - b);
    if (heights[0] < heights[heights.length - 1] * 0.72) continue;
    const x1 = Math.min(...group.map((c) => c.x));
    const y1 = Math.min(...group.map((c) => c.y));
    const x2 = Math.max(...group.map((c) => c.x + c.w));
    const y2 = Math.max(...group.map((c) => c.y + c.h));
    rows.push({ comps: group, x1, y1, w: x2 - x1, h: y2 - y1 });
  }
  // Wider rows are more specific: three digits beat a stray single blob.
  rows.sort((a, b) => b.comps.length - a.comps.length || b.w - a.w);
  return rows;
}

function validCounter(text: string): number | null {
  if (!/^\d{1,3}$/.test(text)) return null;
  if (text.length > 1 && text.startsWith("0")) return null;
  const value = Number(text);
  return value >= 0 && value <= 100 ? value : null;
}

/**
 * Extract the counter from a recognized line.
 *
 * The fixed band normally contains only the digits, but a layout shift can put
 * the `剩余` / `Remaining` label at the top edge and the line head then returns
 * `剩余 50`.  Taking the single digit run keeps the read without accepting a
 * longer number from mixed text.
 */
function parseCounterText(text: string): number | null {
  const compact = normalizeDigits(text).replace(/\s+/g, "");
  const match = compact.match(/\d+/);
  if (!match) return null;
  return validCounter(match[0]);
}

function validPenalty(text: string): number | null {
  if (!/^\d{1,2}$/.test(text)) return null;
  if (text.length > 1 && text.startsWith("0")) return null;
  const value = Number(text);
  return value >= 1 && value <= 99 ? value : null;
}

function subPlane(
  gray: Uint8Array,
  width: number,
  height: number,
  box: BoxFraction,
  offset?: ObjectiveOffset,
): SubPlane {
  const dx = offset?.dx ?? 0;
  const dy = offset?.dy ?? 0;
  const x1 = Math.max(0, Math.round(box.x1 * width) + dx);
  const y1 = Math.max(0, Math.round(box.y1 * height) + dy);
  const x2 = Math.min(
    width,
    Math.max(x1 + 1, Math.round(box.x2 * width) + dx),
  );
  const y2 = Math.min(
    height,
    Math.max(y1 + 1, Math.round(box.y2 * height) + dy),
  );
  const w = x2 - x1;
  const h = y2 - y1;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    out.set(
      gray.subarray((y1 + y) * width + x1, (y1 + y) * width + x1 + w),
      y * w,
    );
  }
  return { gray: out, width: w, height: h, x: x1, y: y1 };
}

/**
 * Build a tight line crop for the recognizer from a segmented row.  A couple
 * of pixels of padding preserve the antialiased glyph edge that the CTC head
 * uses to separate 9 from 8.
 */
function rowCrop(sub: SubPlane, row: RowCandidate, pad = 3): Crop {
  const x1 = Math.max(0, row.x1 - pad);
  const y1 = Math.max(0, row.y1 - pad);
  const x2 = Math.min(sub.width, row.x1 + row.w + pad);
  const y2 = Math.min(sub.height, row.y1 + row.h + pad);
  return Crop.fromGray(sub.gray, sub.width, sub.height).sub(x1, y1, x2, y2);
}

/**
 * Read a `+N` penalty pill.
 *
 * A bare bright blob is far too easy to find in the scene, so both the plus
 * sign and the digits after it must be present: the plus is a roughly square
 * glyph about 70% of the digit height, and 1-2 digits share its baseline.
 */
async function readPenaltyRow(
  sub: SubPlane,
  recognize: LineRecognizer,
): Promise<number | null> {
  const threshold = otsuThreshold(sub.gray);
  const mask = new Uint8Array(sub.gray.length);
  for (let i = 0; i < sub.gray.length; i++) {
    mask[i] = sub.gray[i] >= threshold ? 1 : 0;
  }
  const comps = connectedComponents(mask, sub.width, sub.height);
  const digits = comps.filter((c) =>
    c.h >= PENALTY_GLYPH.minH && c.h <= PENALTY_GLYPH.maxH &&
    c.w >= PENALTY_GLYPH.minW && c.w <= PENALTY_GLYPH.maxW &&
    c.h >= c.w * 1.05 &&
    c.area >= Math.max(50, 0.22 * c.w * c.h)
  ).sort((a, b) => a.x - b.x);
  const pluses = comps.filter((c) => {
    const ratio = c.w / c.h;
    return c.h >= 14 && c.h <= 26 && c.w >= 14 && c.w <= 26 &&
      ratio >= 0.6 && ratio <= 1.4 &&
      c.area >= 0.35 * c.w * c.h;
  });
  for (const plus of pluses) {
    const near = digits.filter((d) =>
      d.x >= plus.x + plus.w - 2 &&
      Math.abs((d.y + d.h) - (plus.y + plus.h)) <= plus.h * 0.45
    );
    const first = near[0];
    if (!first || first.x - (plus.x + plus.w) > plus.h * 0.7) continue;
    const line = [first];
    for (const digit of near.slice(1)) {
      if (line.length >= 2) break;
      const last = line[line.length - 1];
      if (digit.x - (last.x + last.w) > plus.h * 0.7) break;
      line.push(digit);
    }
    if (!line.length) continue;
    const x1 = line[0].x;
    const x2 = line[line.length - 1].x + line[line.length - 1].w;
    const y1 = Math.min(plus.y, ...line.map((d) => d.y));
    const y2 = Math.max(
      plus.y + plus.h,
      ...line.map((d) => d.y + d.h),
    );
    const reading = await recognize(
      rowCrop(sub, {
        comps: line,
        x1,
        y1,
        w: x2 - x1,
        h: y2 - y1,
      }, 3),
    );
    if (!reading) continue;
    const value = validPenalty(normalizeDigits(reading.text));
    if (value !== null && reading.confidence >= PENALTY_CONFIDENCE) {
      return value;
    }
  }
  return null;
}

/**
 * Decode one objective crop into raw counters.
 *
 * The two counters are read from fixed normalised bands with the line
 * recognizer: the objective glyphs are larger than the timer font and the tiny
 * digit classifier confuses 99 with 88, while PP-OCRv5 reads the band
 * reliably in ~3-8 ms and does not depend on a per-frame Otsu split (the plate
 * colour and brightness change with control).  The caller only runs this while
 * the battle timer proves the HUD is up; the tracker then requires a second
 * agreeing frame, so a Turf War scene (which has no plates) or a covered HUD
 * cannot publish a number.
 */
export async function readObjectiveCrop(
  crop: Crop,
  recognize: LineRecognizer,
  offset?: ObjectiveOffset,
): Promise<ObjectiveRaw | null> {
  const gray = lumaPlane(crop.data, crop.width, crop.height);

  const decode = async (
    box: BoxFraction,
  ): Promise<{ value: number; confidence: number } | null> => {
    const sub = subPlane(gray, crop.width, crop.height, box, offset);
    const reading = await recognize(
      Crop.fromGray(sub.gray, sub.width, sub.height),
    );
    if (!reading) return null;
    const value = parseCounterText(reading.text);
    if (value === null || reading.confidence < MAIN_CONFIDENCE) return null;
    return { value, confidence: reading.confidence };
  };
  const [stdMy, stdEnemy] = await Promise.all([
    decode(REL.mainLeft),
    decode(REL.mainRight),
  ]);
  const [myRead, enemyRead] = await Promise.all([
    stdMy ? Promise.resolve(stdMy) : decode(REL.mainLeftLow),
    stdEnemy ? Promise.resolve(stdEnemy) : decode(REL.mainRightLow),
  ]);
  if (!myRead || !enemyRead) return null;

  const raw: ObjectiveRaw = {
    myRemaining: myRead.value,
    enemyRemaining: enemyRead.value,
    confidence: Math.min(myRead.confidence, enemyRead.confidence),
  };

  const penaltyLeft = subPlane(
    gray,
    crop.width,
    crop.height,
    REL.penaltyLeft,
    offset,
  );
  const penaltyRight = subPlane(
    gray,
    crop.width,
    crop.height,
    REL.penaltyRight,
    offset,
  );
  const [myPenalty, enemyPenalty] = await Promise.all([
    readPenaltyRow(penaltyLeft, recognize),
    readPenaltyRow(penaltyRight, recognize),
  ]);
  if (myPenalty !== null) raw.myPenalty = myPenalty;
  if (enemyPenalty !== null) raw.enemyPenalty = enemyPenalty;

  raw.mode = classifyMode(gray, crop.width, crop.height, REL.icon, offset);
  if (raw.mode === "unknown") delete raw.mode;
  return raw;
}

/**
 * Best-effort mode from the centre icon.
 *
 * The anchor glyph is the verifiable Tower Control HUD icon and refines the
 * pre-battle rule hint when no OCR latch exists.  Other symbols are left
 * `unknown` rather than guessed: the counts are mode-agnostic and the rule
 * banner OCR (`mode_hint.ts`) already covers all four ranked modes.
 */
function classifyMode(
  gray: Uint8Array,
  width: number,
  height: number,
  box: BoxFraction,
  offset?: ObjectiveOffset,
): ObjectiveMode {
  const sub = subPlane(gray, width, height, box, offset);
  const mask = new Uint8Array(sub.gray.length);
  for (let i = 0; i < sub.gray.length; i++) {
    mask[i] = sub.gray[i] >= 195 ? 1 : 0;
  }
  const comps = connectedComponents(mask, sub.width, sub.height).filter((c) =>
    c.h >= 24 && c.h <= 48 && c.w >= 20 && c.w <= 56 &&
    c.area >= 0.2 * c.w * c.h
  );
  if (!comps.length) return "unknown";
  comps.sort((a, b) => b.area - a.area);
  const grid = normalizeGlyph(mask, sub.width, comps[0]);
  return glyphIou(grid, TOWER_TEMPLATE) >= 0.6 ? "tower" : "unknown";
}

function normalizeGlyph(
  mask: Uint8Array,
  width: number,
  glyph: Component,
): boolean[] {
  const grid: boolean[] = [];
  for (let gy = 0; gy < 16; gy++) {
    for (let gx = 0; gx < 16; gx++) {
      const x0 = glyph.x + Math.floor(gx * glyph.w / 16);
      const x1 = glyph.x + Math.max(
        Math.floor(gx * glyph.w / 16) + 1,
        Math.floor((gx + 1) * glyph.w / 16),
      );
      const y0 = glyph.y + Math.floor(gy * glyph.h / 16);
      const y1 = glyph.y + Math.max(
        Math.floor(gy * glyph.h / 16) + 1,
        Math.floor((gy + 1) * glyph.h / 16),
      );
      let count = 0;
      let filled = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          count++;
          filled += mask[y * width + x];
        }
      }
      grid.push(count > 0 && filled / count >= 0.4);
    }
  }
  return grid;
}

function glyphIou(
  grid: readonly boolean[],
  template: readonly string[],
): number {
  let inter = 0;
  let union = 0;
  for (let i = 0; i < 256; i++) {
    const want = template[(i / 16) | 0]?.[i % 16] === "#";
    const got = grid[i] ?? false;
    if (want && got) inter++;
    if (want || got) union++;
  }
  return union ? inter / union : 0;
}

/**
 * Temporal contract for one ranked battle.
 *
 * Raw per-frame reads are applied only when:
 *   - both counters were decoded in the same frame,
 *   - the new pair is not greater than the current pair (counters never rise
 *     inside one battle),
 *   - the same pair was seen on a second agreeing read, and
 *   - the optional penalty pill is also stable.
 *
 * A drop larger than 8 points while the HUD has been continuously readable is
 * refused outright (a segmentation slip); after an occlusion gap the same
 * check is skipped and a legitimate jump is accepted once it repeats.
 */
export class ObjectiveScoreTracker {
  #session = -1;
  #current: ObjectiveState | null = null;
  #pending: { my: number; enemy: number; t: number; hits: number } | null =
    null;
  #seedRun: {
    my: number;
    enemy: number;
    startMy: number;
    startEnemy: number;
    hits: number;
    sameHits: number;
    t: number;
  } | null = null;
  #resetHits = 0;
  #penaltyPending: Record<
    "my" | "enemy",
    { value: number | null; hits: number } | null
  > = { my: null, enemy: null };
  #lastAcceptedT = -Infinity;
  #modeVotes: Partial<Record<ObjectiveMode, number>> = {};
  #mode: ObjectiveMode = "unknown";
  /** Pre-battle rule hint; survives per-battle reset and wins over HUD votes. */
  #hint: ModeHint | null = null;

  get state(): ObjectiveState | null {
    return this.#current;
  }

  get mode(): ObjectiveMode {
    return this.#mode;
  }

  /**
   * Latch the rule detected on the lobby / VS / result screen.  `turf` clears
   * the objective because Turf War has no plates; a ranked hint also labels the
   * current battle immediately.
   */
  setHint(hint: ModeHint): void {
    this.#hint = hint;
    if (hint === "turf") {
      this.#current = null;
      this.#pending = null;
      this.#seedRun = null;
      this.#mode = "unknown";
      return;
    }
    this.#mode = hint;
    if (this.#current) this.#current.mode = hint;
  }

  reset(): void {
    this.#current = null;
    this.#pending = null;
    this.#seedRun = null;
    this.#resetHits = 0;
    this.#penaltyPending = { my: null, enemy: null };
    this.#lastAcceptedT = -Infinity;
    this.#modeVotes = {};
    this.#mode = this.#hint && this.#hint !== "turf" ? this.#hint : "unknown";
    this.#session = -1;
  }

  /** Feed one raw read (or `null` when the HUD was unreadable). */
  update(
    t: number,
    raw: ObjectiveRaw | null,
    sessionId = 0,
  ): ObjectiveState | null {
    if (sessionId !== this.#session) {
      this.reset();
      this.#session = sessionId;
    }
    if (this.#hint === "turf") return null;
    if (!raw) {
      // A single dropped/unreadable frame between two agreeing reads must not
      // throw the candidate away (the CTC head can miss during a HUD
      // animation).  Keep it for a short window, then forget it.
      if (this.#pending && t - this.#pending.t > 0.8) this.#pending = null;
      if (this.#seedRun && t - this.#seedRun.t > 0.8) this.#seedRun = null;
      return this.#current;
    }

    if (raw.mode && raw.mode !== "unknown" && this.#hint === null) {
      this.#modeVotes[raw.mode] = (this.#modeVotes[raw.mode] ?? 0) + 1;
      if ((this.#modeVotes[raw.mode] ?? 0) >= 2) this.#mode = raw.mode;
    }

    const current = this.#current;
    if (!current) {
      this.#seed(t, raw);
      this.#applyPenalty(raw);
      return this.#current;
    }

    // A full 100/100 after a lower pair is a new battle whose HMM session was
    // not split (back-to-back matches).  Three agreeing frames rule out a
    // one-off OCR slip.
    if (
      raw.myRemaining === 100 && raw.enemyRemaining === 100 &&
      (current.myRemaining < 100 || current.enemyRemaining < 100)
    ) {
      this.#resetHits++;
      if (this.#resetHits >= 3) {
        this.#current = this.#build(100, 100);
        this.#lastAcceptedT = t;
        this.#resetHits = 0;
      }
      return this.#current;
    }
    this.#resetHits = 0;

    // Counters cannot rise inside a battle; a higher pair is a misread or a
    // stale frame, never a real score.
    if (
      raw.myRemaining > current.myRemaining ||
      raw.enemyRemaining > current.enemyRemaining
    ) {
      this.#pending = null;
      this.#applyPenalty(raw);
      return current;
    }

    if (
      raw.myRemaining === current.myRemaining &&
      raw.enemyRemaining === current.enemyRemaining
    ) {
      this.#pending = null;
      this.#lastAcceptedT = Math.max(this.#lastAcceptedT, t);
      this.#applyPenalty(raw);
      return current;
    }

    const drop = Math.max(
      current.myRemaining - raw.myRemaining,
      current.enemyRemaining - raw.enemyRemaining,
    );
    const continuous = t - this.#lastAcceptedT <= 1.5;
    // At 5 Hz the tower/zone/rainmaker cannot move more than a handful of
    // points between two readable frames.  A 20-point "drop" on a continuously
    // readable HUD is a segmentation slip; refuse it instead of waiting for it
    // to repeat three times and poison the monotonic lock.
    if (continuous && drop > 8) {
      this.#pending = null;
      this.#applyPenalty(raw);
      return current;
    }
    const needed = 2;
    if (
      this.#pending && this.#pending.my === raw.myRemaining &&
      this.#pending.enemy === raw.enemyRemaining
    ) {
      this.#pending.hits++;
    } else {
      this.#pending = {
        my: raw.myRemaining,
        enemy: raw.enemyRemaining,
        t,
        hits: 1,
      };
    }
    if (this.#pending.hits >= needed) {
      this.#current = {
        ...this.#build(raw.myRemaining, raw.enemyRemaining),
        ...(current.myPenalty !== undefined
          ? { myPenalty: current.myPenalty }
          : {}),
        ...(current.enemyPenalty !== undefined
          ? { enemyPenalty: current.enemyPenalty }
          : {}),
      };
      this.#pending = null;
      this.#lastAcceptedT = t;
    }
    this.#applyPenalty(raw);
    return this.#current;
  }

  /**
   * Lock the first pair of a battle.  Mid-battle captures start below 100, and
   * a live counter may change between two reads, so three consecutive
   * non-increasing reads spanning at most four points adopt the latest pair.
   * A single bad segmentation therefore cannot lock a wrong baseline for the
   * whole battle.
   */
  #seed(t: number, raw: ObjectiveRaw): void {
    const run = this.#seedRun;
    if (
      run && run.my === raw.myRemaining && run.enemy === raw.enemyRemaining
    ) {
      run.hits++;
      run.sameHits++;
      run.t = t;
    } else if (
      run && raw.myRemaining <= run.my && raw.enemyRemaining <= run.enemy &&
      run.my - raw.myRemaining <= 8 && run.enemy - raw.enemyRemaining <= 8
    ) {
      run.my = raw.myRemaining;
      run.enemy = raw.enemyRemaining;
      run.hits++;
      run.sameHits = 1;
      run.t = t;
    } else {
      this.#seedRun = {
        my: raw.myRemaining,
        enemy: raw.enemyRemaining,
        startMy: raw.myRemaining,
        startEnemy: raw.enemyRemaining,
        hits: 1,
        sameHits: 1,
        t,
      };
    }
    const seed = this.#seedRun!;
    const stable = seed.sameHits >= 3;
    const tight = seed.hits >= 3 && seed.startMy - seed.my <= 4 &&
      seed.startEnemy - seed.enemy <= 4;
    if (stable || tight) {
      this.#current = this.#build(seed.my, seed.enemy);
      this.#seedRun = null;
      this.#lastAcceptedT = t;
    }
  }

  #build(my: number, enemy: number): ObjectiveState {
    return {
      myRemaining: my,
      enemyRemaining: enemy,
      myLead: enemy - my,
      mode: this.#mode,
    };
  }

  /**
   * Penalties live in their own optional pills; they may appear, grow or clear
   * during a battle.  Two agreeing frames apply a change, three clean frames
   * clear a disappeared pill.
   */
  #applyPenalty(raw: ObjectiveRaw): void {
    this.#applyPenaltySide("my", raw.myPenalty);
    this.#applyPenaltySide("enemy", raw.enemyPenalty);
  }

  #applyPenaltySide(side: "my" | "enemy", value: number | undefined): void {
    const current = this.#current;
    if (!current) return;
    if (value !== undefined && (value < 1 || value > 99)) value = undefined;
    const key = side === "my" ? "myPenalty" : "enemyPenalty";
    const existing = current[key];
    if (value === undefined) {
      if (existing === undefined) return;
      const pending = this.#penaltyPending[side];
      if (pending && pending.value === null) {
        pending.hits++;
        if (pending.hits >= 3) {
          delete current[key];
          this.#penaltyPending[side] = null;
        }
      } else {
        this.#penaltyPending[side] = { value: null, hits: 1 };
      }
      return;
    }
    if (value === existing) {
      this.#penaltyPending[side] = null;
      return;
    }
    const pending = this.#penaltyPending[side];
    if (pending && pending.value === value) {
      pending.hits++;
      if (pending.hits >= 2) {
        current[key] = value;
        this.#penaltyPending[side] = null;
      }
    } else {
      this.#penaltyPending[side] = { value, hits: 1 };
    }
  }
}

/** Convenience wrapper used by the live pipeline. */
export class ObjectiveScoreReader {
  #recognize: LineRecognizer;
  #tracker = new ObjectiveScoreTracker();

  constructor(recognize: LineRecognizer) {
    this.#recognize = recognize;
  }

  get state(): ObjectiveState | null {
    return this.#tracker.state;
  }

  /** Latch the rule name seen on the pre-battle / result screen. */
  setModeHint(hint: ModeHint): void {
    this.#tracker.setHint(hint);
  }

  reset(): void {
    this.#tracker.reset();
  }

  /**
   * Read one objective crop and advance the tracker.  `readable` is false when
   * the pipeline knows the HUD is hidden (X-map, result screen, menu); the
   * last confirmed score is then held instead of being replaced by noise.
   */
  async observe(
    crop: Crop,
    t: number,
    sessionId: number,
    readable: boolean,
    offset?: ObjectiveOffset,
  ): Promise<ObjectiveState | null> {
    if (!readable) return this.#tracker.update(t, null, sessionId);
    const raw = await readObjectiveCrop(crop, this.#recognize, offset);
    return this.#tracker.update(t, raw, sessionId);
  }
}
