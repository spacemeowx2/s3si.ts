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
  /** 8 rows x 64 columns of text ink, relative to the capsule text area. */
  patch: Float32Array;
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
/** A real icon block spans the white squid and the ink hand (~98 px). */
const MIN_ICON_RUN = 40;
/** A kill capsule is ~512 px wide; the map's 开始地点 label is only ~263. */
const CARD_W = 512;
const MIN_CARD_RUN = 380;
/** A full-width dark background run is not a capsule. */
const MAX_CARD_RUN = 560;
/** The capsule's left edge sits near the crop edge; allow the rounded corner. */
const LEFT_EDGE = 120;
const CARD_H_MIN = 42;
const CARD_H_NOMINAL_MAX = 55;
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
/** Perceptual threshold for "same physical text line" (normalized cosine). */
export const CARD_SIMILARITY_MIN = 0.55;
/**
 * The capsule fill is translucent, so raw luma carries the moving game scene
 * behind the toast.  The banner text is white; only ink above this floor
 * identifies the card.  Subtracting the floor keeps anti-aliased glyph edges.
 */
const TEXT_INK_LUMA = 220;
const GRID_W = 64;
const GRID_H = 8;
/** The capsule is a fixed UI size; sample a fixed window, not the detected box. */
const PRINT_W = 240;
const PRINT_H = 52;
/** Alignment search for detector jitter (one grid cell horizontally). */
const SHIFT_X = 2;
const SHIFT_Y = 1;

/**
 * Downsample the ink inside a fixed capsule window into a 64x8 patch.  The
 * card-relative grid removes detector position and the ink floor removes the
 * background scene, so two frames of one capsule stay close while two
 * different victim names (or a different banner) diverge.
 */
function cardFingerprint(
  frame: FeedCardFrame,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): CardFingerprint {
  const patch = new Float32Array(GRID_W * GRID_H);
  const width = Math.max(1, x2 - x1);
  const height = Math.max(1, y2 - y1);
  for (let gy = 0; gy < GRID_H; gy++) {
    const sy1 = y1 + Math.floor((gy * height) / GRID_H);
    const sy2 = y1 + Math.floor(((gy + 1) * height) / GRID_H);
    for (let gx = 0; gx < GRID_W; gx++) {
      const sx1 = x1 + Math.floor((gx * width) / GRID_W);
      const sx2 = x1 + Math.floor(((gx + 1) * width) / GRID_W);
      let sum = 0;
      let count = 0;
      for (let y = sy1; y < sy2; y++) {
        for (let x = sx1; x < sx2; x++) {
          sum += Math.max(0, lumaAt(frame, x, y) - TEXT_INK_LUMA);
          count++;
        }
      }
      patch[gy * GRID_W + gx] = count ? sum / count : 0;
    }
  }
  return { patch };
}

/**
 * Zero-mean normalized cross-correlation (NCC) of two ink patches, maximised
 * over a small translation.  The detector's capsule edge jitters by a pixel or
 * two, which would otherwise decorrelate the thin glyph strokes; a real text
 * change still stays far below the capsule threshold.
 */
export function cardSimilarity(
  a: CardFingerprint,
  b: CardFingerprint,
): number {
  if (
    a.patch.length !== GRID_W * GRID_H ||
    b.patch.length !== GRID_W * GRID_H
  ) {
    return ncc(a.patch, b.patch, 0, 0);
  }
  let best = -1;
  for (let dy = -SHIFT_Y; dy <= SHIFT_Y; dy++) {
    for (let dx = -SHIFT_X; dx <= SHIFT_X; dx++) {
      best = Math.max(best, ncc(a.patch, b.patch, dx, dy));
    }
  }
  return best;
}

function ncc(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  dx: number,
  dy: number,
): number {
  let meanA = 0;
  let meanB = 0;
  let count = 0;
  for (let gy = 0; gy < GRID_H; gy++) {
    const by = gy + dy;
    if (by < 0 || by >= GRID_H) continue;
    for (let gx = 0; gx < GRID_W; gx++) {
      const bx = gx + dx;
      if (bx < 0 || bx >= GRID_W) continue;
      meanA += a[gy * GRID_W + gx] ?? 0;
      meanB += b[by * GRID_W + bx] ?? 0;
      count++;
    }
  }
  if (!count) return 0;
  meanA /= count;
  meanB /= count;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let gy = 0; gy < GRID_H; gy++) {
    const by = gy + dy;
    if (by < 0 || by >= GRID_H) continue;
    for (let gx = 0; gx < GRID_W; gx++) {
      const bx = gx + dx;
      if (bx < 0 || bx >= GRID_W) continue;
      const left = (a[gy * GRID_W + gx] ?? 0) - meanA;
      const right = (b[by * GRID_W + bx] ?? 0) - meanB;
      dot += left * right;
      normA += left * left;
      normB += right * right;
    }
  }
  if (normA === 0 || normB === 0) {
    return normA === normB ? 1 : 0;
  }
  return Math.max(-1, Math.min(1, dot / Math.sqrt(normA * normB)));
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

/**
 * Vertical centre of the white text ink line inside a candidate capsule.
 *
 * Dark gameplay above or below a capsule merges with its dark border and pulls
 * the outer dark-run bounds by 10–25 px while the text itself does not move.
 * Anchoring the fingerprint window and track centre to the text ink band makes
 * both invariant to border bleed, symmetric with `textLeftEdge` on X.
 */
function textInkCenterY(
  frame: FeedCardFrame,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number | null {
  const top = Math.max(0, y1);
  const bot = Math.min(frame.height - 1, y2);
  if (bot < top || x2 <= x1) return null;
  const rows = bot - top + 1;
  const weights = new Float32Array(rows);
  let peakIdx = -1;
  let peakWeight = 0;
  for (let ry = top; ry <= bot; ry++) {
    let w = 0;
    for (let x = x1; x < x2; x++) {
      const ink = lumaAt(frame, x, ry) - TEXT_INK_LUMA;
      if (ink > 0) w += ink;
    }
    const idx = ry - top;
    weights[idx] = w;
    if (w > peakWeight) {
      peakWeight = w;
      peakIdx = idx;
    }
  }
  if (peakIdx < 0 || peakWeight <= 0) return null;
  // Expand across the single glyph line (~26–32 px tall; ±30 px reaches the
  // entire line even when `peakIdx` sits on the top or bottom horizontal
  // stroke, e.g. Chinese glyphs with heavy bottom bars).  Thresholding at 15%
  // of peak weight rejects thin border/icon bleed outside the text line and
  // stops cleanly before any adjacent capsule 65 px away.
  const maxRadius = 30;
  const floor = peakWeight * 0.15;
  let lo = peakIdx;
  let empty = 0;
  for (let i = peakIdx - 1; i >= Math.max(0, peakIdx - maxRadius); i--) {
    if (weights[i] >= floor) {
      lo = i;
      empty = 0;
    } else if (++empty >= 2) {
      break;
    }
  }
  let hi = peakIdx;
  empty = 0;
  for (
    let i = peakIdx + 1;
    i <= Math.min(rows - 1, peakIdx + maxRadius);
    i++
  ) {
    if (weights[i] >= floor) {
      hi = i;
      empty = 0;
    } else if (++empty >= 2) {
      break;
    }
  }
  let sumY = 0;
  let sumW = 0;
  for (let i = lo; i <= hi; i++) {
    const w = weights[i];
    if (w > 0) {
      sumY += (top + i) * w;
      sumW += w;
    }
  }
  return sumW > 0 ? sumY / sumW : null;
}

/** First column carrying text ink; the name starts here and is left-aligned. */
function textLeftEdge(
  frame: FeedCardFrame,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  for (let x = x1; x < x2; x++) {
    for (let y = y1; y < y2; y++) {
      if (lumaAt(frame, x, y) > TEXT_INK_LUMA) return x;
    }
  }
  return x1;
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
    if (x2 - x1 > MAX_CARD_RUN) continue;
    // A real capsule ends well inside the crop.  The special-weapon prompt
    // ("press 2R") is a jagged capsule that reaches the crop edge and would
    // otherwise be tracked as a second kill card.
    if (x2 >= frame.width - 8) continue;
    const cardH = bottom - y + 1;
    if (cardH < CARD_H_MIN) continue;

    // A capsule sliding in from the left has its left edge clipped at x=0 (or
    // broken by the bright icon), while its right edge stays at cardLeft + 512.
    // Anchoring the icon/text search to `min(x1, x2 - CARD_W)` prevents the
    // icon window from sliding into the text during horizontal slide-in.
    const nominalLeft = Math.min(x1, x2 - CARD_W);
    const probeX1 = Math.max(0, Math.min(nominalLeft + TEXT_FALLBACK, x2 - 40));
    if (
      brightPixels(frame, probeX1, y + 8, x2 - 4, bottom - 6) < MIN_TEXT_PIXELS
    ) {
      continue;
    }

    // Locate the text line vertically before sampling the icon or fingerprint:
    // dark background touching the top border can pull `y` up by 15–25 px (and
    // truncate `bottom` at `y + CARD_H_MAX`), so scan slightly past `bottom`
    // to keep the full glyph band unclipped.
    const inkYc = textInkCenterY(
      frame,
      probeX1,
      y + 4,
      x2 - 4,
      cardH > CARD_H_NOMINAL_MAX
        ? Math.min(frame.height - 1, bottom + 6)
        : Math.max(y + 4, bottom - 4),
    );
    const bandY1 = inkYc !== null
      ? Math.max(
        0,
        Math.min(
          Math.floor(inkYc - PRINT_H / 2 - 1),
          frame.height - PRINT_H,
        ),
      )
      : Math.max(0, y - 1);
    const bandY2 = Math.min(frame.height - 1, bandY1 + PRINT_H - 1);
    // Keep exact border rows on clean capsules; re-centre dark-bleed boxes
    // (h > CARD_H_NOMINAL_MAX) around the text band so both OCR and the icon
    // probe stay inside the real capsule.
    const cardY1 = cardH > CARD_H_NOMINAL_MAX && inkYc !== null ? bandY1 : y;
    const cardY2 = cardH > CARD_H_NOMINAL_MAX && inkYc !== null
      ? bandY2
      : bottom;

    // Icon block: the rightmost ink column in the fixed icon window.  The
    // white skull and the team-coloured hand are both "not the dark fill".
    let iconX1 = -1;
    let iconX2 = -1;
    const iconStart = Math.max(0, nominalLeft + ICON_LEFT);
    const iconEnd = Math.min(nominalLeft + ICON_RIGHT, x2 - 40);
    for (let x = iconStart; x <= iconEnd; x++) {
      if (inkColumn(frame, x, cardY1 + 8, cardY2 - 7) >= 3) {
        if (iconX1 < 0) iconX1 = x;
        iconX2 = x;
      }
    }
    // A real Splatoon capsule always has the squid/hand icon block.  A dark
    // background band without it is not a notification card.
    if (iconX1 < 0 || iconX2 - iconX1 < MIN_ICON_RUN) continue;

    const textFloor = Math.max(0, nominalLeft + TEXT_FALLBACK);
    const textX1 = iconX2 >= nominalLeft + 100
      ? Math.min(iconX2 + 2, textFloor)
      : textFloor;
    const textX2 = Math.min(x2 - TEXT_PAD_RIGHT, frame.width - 1);
    if (textX2 - textX1 < 40) continue;

    const yc = inkYc !== null
      ? Math.round(inkYc * 2) / 2
      : (cardY1 + cardY2) / 2;
    // Two detections closer than a card height are the same capsule.
    if (cards.some((card) => Math.abs(card.yc - yc) < CARD_H_MIN)) continue;

    // The identity patch is anchored to the text ink on both axes: left edge
    // on X (`inkX1`) and text-line vertical centre on Y (`bandY1`).  Neither
    // depends on the noisy capsule borders or horizontal slide-in position.
    const inkX1 = textLeftEdge(
      frame,
      Math.max(0, iconX2 + 2),
      cardY1 + 8,
      textX2,
      cardY2 - 6,
    );
    const printX1 = Math.max(
      0,
      Math.min(inkX1 - 2, frame.width - PRINT_W - 1),
    );
    const printX2 = printX1 + PRINT_W;
    const printY1 = bandY1;
    const printY2 = Math.min(printY1 + PRINT_H, frame.height - 1);
    cards.push({
      x1,
      y1: cardY1,
      x2,
      y2: cardY2,
      iconX1,
      iconX2,
      textX1,
      textX2,
      yc,
      fingerprint: cardFingerprint(
        frame,
        printX1,
        printY1,
        printX2,
        printY2,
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
