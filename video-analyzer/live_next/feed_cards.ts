/**
 * Visual detector for the Splatoon 3 bottom-centre kill-feed card.
 *
 * The game draws every notification as a dark capsule with a fixed-size icon
 * block on the left and a centred text line.  The capsule is ~512x53 in
 * 1920x1080 space and the text is centred inside `[icon_right, card_right]`,
 * so its left edge moves with the victim name: a short Chinese name starts
 * around x=930, while `击倒了Now or Never Seven!` starts at x=825.  A fixed
 * text column (the old 855 / localised 800) therefore clips the first glyph
 * of long names and makes PP-OCRv5 read `击倒了` as `到了`.
 *
 * This module finds the capsule and the icon block from pixels only, then
 * returns the dynamic text ROI `[icon_right + pad, card_right - pad]` for the
 * recogniser.  It is language agnostic and also rejects the X-map's
 * `开始地点` label (a 263x93 capsule), which shares the feed crop but has no
 * kill icon.
 *
 * Coordinates are in the feed crop space (`KILLFEED`, 599x278 in the live
 * path).  The module deliberately takes a structural frame type instead of
 * importing `Crop` from `ocr.ts`, so the detector stays testable with plain
 * buffers and there is no module cycle.
 */

/** Any BGR24 image: the feed crop in production, a synthetic buffer in tests. */
export type FeedCardFrame = {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
};

export type CardFingerprint = {
  /** 16 rows x 64 columns of bright-text bits, relative to the text line. */
  bits: Uint8Array;
  /** Bright pixels / text-ROI area. */
  bright: number;
  /** Horizontal bright-pixel span / text-ROI width. */
  span: number;
};

export type FeedCard = {
  /** Capsule bounds inside the feed crop. */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Icon block bounds (white squid + team-coloured ink hand). */
  iconX1: number;
  iconX2: number;
  /** Dynamic text ROI; excludes the icon and the capsule edge. */
  textX1: number;
  textX2: number;
  /** Vertical centre, used to track a card across frames. */
  yc: number;
  /** Relative perceptual signature of the text line. */
  fingerprint: CardFingerprint;
};

/** The capsule fill is near-black in every stage; 80 keeps compression noise out. */
const DARK_LUMA = 80;
/** A kill capsule is ~512 px wide; the map's 开始地点 label is only ~263. */
const MIN_CARD_RUN = 380;
/** The capsule's left edge sits near the crop edge; allow the rounded corner. */
const LEFT_EDGE = 120;
const CARD_H_MIN = 42;
const CARD_H_MAX = 66;
/** Bottom edge must start within this many px of the top edge's left side. */
const EDGE_TOLERANCE = 20;
/** Fixed icon block: measured 715..815 px, i.e. card_left+11..card_left+111. */
const ICON_LEFT = 8;
const ICON_RIGHT = 124;
/** Fallback text start when the icon cannot be read (measured icon_right + 1). */
const TEXT_FALLBACK = 112;
const TEXT_PAD_RIGHT = 8;
/** A real card carries a bright text line; a solid dark block does not. */
const MIN_TEXT_PIXELS = 40;

/** Vertical distance between two stacked notification cards, in px. */
export const FEED_CARD_PITCH = 65;
/** Perceptual threshold for "same physical text line". */
export const CARD_SIMILARITY_MIN = 0.55;
const GRID_W = 64;
const GRID_H = 16;
const BYTES_PER_ROW = GRID_W / 8;
const BRIGHT_LUMA = 200;
const CELL_BRIGHT_MIN = 2;

function popcount8(value: number): number {
  let v = value & 0xff;
  v = v - ((v >> 1) & 0x55);
  v = (v & 0x33) + ((v >> 2) & 0x33);
  return (v + (v >> 4)) & 0x0f;
}

/**
 * Downsample the bright text line into a 64x16 bitmap.  X is anchored to the
 * fixed text ROI (name width is preserved) and Y to the bright bbox (vertical
 * detector jitter does not move the glyphs); a different victim changes the
 * column profile, which is what `cardSimilarity` compares.
 */
function cardFingerprint(
  frame: FeedCardFrame,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): CardFingerprint {
  const searchY1 = Math.max(0, y1 + 4);
  const searchY2 = Math.min(frame.height, y2 - 4);
  const searchX1 = Math.max(0, x1);
  const searchX2 = Math.min(frame.width, x2);
  const roiWidth = Math.max(1, searchX2 - searchX1);
  let bright = 0;
  let minX = searchX2;
  let maxX = -1;
  let minY = searchY2;
  let maxY = -1;
  for (let y = searchY1; y < searchY2; y++) {
    for (let x = searchX1; x < searchX2; x++) {
      if (lumaAt(frame, x, y) < BRIGHT_LUMA) continue;
      bright++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const bits = new Uint8Array(GRID_H * BYTES_PER_ROW);
  if (maxX < minX || maxY < minY) {
    return { bits, bright: 0, span: 0 };
  }
  const boxW = Math.max(1, maxX - minX + 1);
  const boxH = Math.max(1, maxY - minY + 1);
  for (let gy = 0; gy < GRID_H; gy++) {
    const sy1 = minY + Math.floor((gy * boxH) / GRID_H);
    const sy2 = minY + Math.floor(((gy + 1) * boxH) / GRID_H);
    for (let gx = 0; gx < GRID_W; gx++) {
      // X stays anchored to the fixed text ROI (so name width is preserved);
      // Y is anchored to the bright bbox (so vertical jitter does not matter).
      const sx1 = searchX1 + Math.floor((gx * roiWidth) / GRID_W);
      const sx2 = searchX1 + Math.floor(((gx + 1) * roiWidth) / GRID_W);
      let hits = 0;
      for (let y = sy1; y < sy2; y++) {
        for (let x = sx1; x < sx2; x++) {
          if (lumaAt(frame, x, y) >= BRIGHT_LUMA) hits++;
        }
      }
      if (hits >= CELL_BRIGHT_MIN) {
        bits[gy * BYTES_PER_ROW + (gx >> 3)] |= 1 << (gx & 7);
      }
    }
  }
  return {
    bits,
    bright: bright / (boxW * boxH),
    span: boxW / roiWidth,
  };
}

/** 0..1 perceptual similarity: global + worst-column-band IoU + width/density. */
export function cardSimilarity(
  a: CardFingerprint,
  b: CardFingerprint,
): number {
  let intersection = 0;
  let union = 0;
  for (let i = 0; i < a.bits.length; i++) {
    const left = a.bits[i] ?? 0;
    const right = b.bits[i] ?? 0;
    intersection += popcount8(left & right);
    union += popcount8(left | right);
  }
  const iou = union ? intersection / union : 1;
  // A constant verb occupies most of the line; a changed victim only changes
  // one column band.  Taking the worst informative band exposes that change.
  let minBand = 1;
  let bands = 0;
  for (let band = 0; band < BYTES_PER_ROW; band++) {
    let bandIntersection = 0;
    let bandUnion = 0;
    for (let row = 0; row < GRID_H; row++) {
      const index = row * BYTES_PER_ROW + band;
      const left = a.bits[index] ?? 0;
      const right = b.bits[index] ?? 0;
      bandIntersection += popcount8(left & right);
      bandUnion += popcount8(left | right);
    }
    if (bandUnion < 4) continue;
    bands++;
    minBand = Math.min(minBand, bandIntersection / bandUnion);
  }
  if (!bands) minBand = iou;
  const span = 1 - Math.abs(a.span - b.span) / Math.max(a.span, b.span, 0.01);
  const bright = 1 - Math.abs(a.bright - b.bright) /
      Math.max(a.bright, b.bright, 0.001);
  return Math.max(
    0,
    Math.min(1, 0.1 * iou + 0.7 * minBand + 0.1 * span + 0.1 * bright),
  );
}

type RowRun = { x1: number; x2: number } | null;

function lumaAt(frame: FeedCardFrame, x: number, y: number): number {
  const i = (y * frame.width + x) * 3;
  const d = frame.data;
  return (d[i] + d[i + 1] + d[i + 2]) / 3;
}

/** Longest dark run on one row, anchored near the card's left edge. */
function rowRun(frame: FeedCardFrame, y: number): RowRun {
  const { data, width } = frame;
  let best: RowRun = null;
  let start = -1;
  for (let x = 0; x <= width; x++) {
    const dark = x < width &&
      (data[(y * width + x) * 3] + data[(y * width + x) * 3 + 1] +
              data[(y * width + x) * 3 + 2]) / 3 < DARK_LUMA;
    if (dark && start < 0) {
      start = x;
    } else if (!dark && start >= 0) {
      const len = x - start;
      if (
        len >= MIN_CARD_RUN && start <= LEFT_EDGE &&
        (!best || len > best.x2 - best.x1)
      ) {
        best = { x1: start, x2: x - 1 };
      }
      start = -1;
    }
  }
  return best;
}

/** Non-dark pixel count in one column slice (icon ink, including team colour). */
function inkColumn(
  frame: FeedCardFrame,
  x: number,
  y1: number,
  y2: number,
): number {
  const { data } = frame;
  let count = 0;
  for (let y = y1; y < y2; y++) {
    const i = (y * frame.width + x) * 3;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    if (
      Math.max(Math.abs(r - 40), Math.abs(g - 40), Math.abs(b - 40)) > 55
    ) count++;
  }
  return count;
}

/** Bright text pixels inside a rect; used to reject a solid dark block. */
function brightPixels(
  frame: FeedCardFrame,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  let count = 0;
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      if (lumaAt(frame, x, y) > 205) count++;
    }
  }
  return count;
}

/**
 * One card: the first solid row of the capsule plus the last solid row within
 * the card height window.  Text rows break the dark fill, so a single
 * connected component cannot be used; the top/bottom borders are continuous.
 */
function detectCards(frame: FeedCardFrame): FeedCard[] {
  const runs: RowRun[] = [];
  for (let y = 0; y < frame.height; y++) runs.push(rowRun(frame, y));

  const cards: FeedCard[] = [];
  for (let y = 0; y + CARD_H_MIN <= frame.height; y++) {
    const top = runs[y];
    if (!top) continue;
    // Only the first row of a solid border can start a card.
    if (y > 0 && runs[y - 1]) continue;
    // The bottom border of an already-detected card is also a solid run;
    // it must not seed a phantom card that spans into the next one.
    if (cards.some((card) => y >= card.y1 - 3 && y <= card.y2 + 3)) continue;

    let bottom = -1;
    for (let h = CARD_H_MIN; h <= CARD_H_MAX; h++) {
      const run = runs[y + h];
      if (run && run.x1 <= top.x1 + EDGE_TOLERANCE) {
        // A gap after the bottom border means the next card starts below.
        if (bottom >= 0 && y + h - bottom > 2) break;
        bottom = y + h;
      } else if (bottom >= 0) {
        break;
      }
    }
    if (bottom < 0) continue;

    // The first qualifying row is the top of the rounded corner, whose dark
    // run starts well inside the capsule.  Take the minimum left edge over the
    // top border rows to recover the card's true left side (x=704 → local 18).
    let x1 = top.x1;
    for (let d = 1; d <= 8 && y + d <= bottom; d++) {
      const run = runs[y + d];
      if (run) x1 = Math.min(x1, run.x1);
    }
    const x2 = Math.max(top.x2, runs[bottom]!.x2);
    const cardH = bottom - y + 1;
    if (cardH < CARD_H_MIN) continue;

    // Reject solid blocks and non-kill capsules: a card must carry a bright
    // text line to the right of the icon.
    const probeX1 = Math.min(x1 + TEXT_FALLBACK, x2 - 40);
    if (
      brightPixels(frame, probeX1, y + 8, x2 - 4, bottom - 6) < MIN_TEXT_PIXELS
    ) {
      continue;
    }

    // Icon block: the rightmost ink column in the fixed icon window.  The
    // white skull and the team-coloured hand are both "not the dark fill".
    let iconX1 = -1;
    let iconX2 = -1;
    const iconEnd = Math.min(x1 + ICON_RIGHT, x2 - 40);
    for (let x = x1 + ICON_LEFT; x <= iconEnd; x++) {
      if (inkColumn(frame, x, y + 8, bottom - 7) >= 3) {
        if (iconX1 < 0) iconX1 = x;
        iconX2 = x;
      }
    }

    const textX1 = iconX2 >= x1 + 100
      ? Math.min(iconX2 + 2, x1 + TEXT_FALLBACK)
      : x1 + TEXT_FALLBACK;
    const textX2 = Math.min(x2 - TEXT_PAD_RIGHT, frame.width - 1);
    if (textX2 - textX1 < 40) continue;

    const yc = (y + bottom) / 2;
    // Two detections closer than a card height are the same capsule.
    if (cards.some((card) => Math.abs(card.yc - yc) < CARD_H_MIN)) continue;

    // Measure the text-line signature inside the dynamic ROI, relative to the
    // capsule, so a shifted card and compression noise keep the same identity.
    cards.push({
      x1,
      y1: y,
      x2,
      y2: bottom,
      iconX1,
      iconX2,
      textX1,
      textX2,
      yc,
      fingerprint: cardFingerprint(
        frame,
        textX1,
        y + 8,
        Math.min(x2 - 2, frame.width - 1),
        bottom - 6,
      ),
    });
  }
  cards.sort((a, b) => a.y1 - b.y1);
  return cards;
}

/**
 * Find every kill-feed card in one feed crop, oldest (top) first.
 *
 * Returns an empty array for frames without a card, for the X-map's
 * `开始地点` capsule (too narrow / different icon), and for the bright
 * gameplay that leaks into the crop between cards.
 */
export function detectFeedCards(frame: FeedCardFrame): FeedCard[] {
  if (frame.width < 200 || frame.height < 80) return [];
  return detectCards(frame);
}
