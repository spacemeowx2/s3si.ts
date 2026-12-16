import { assertEquals } from "../../dev_deps.ts";
import {
  cardSimilarity,
  detectFeedCards,
  FEED_CARD_PITCH,
} from "./feed_cards.ts";

/** Feed crop is 599x278 in the live path (KILLFEED, 1920x1080 space). */
const W = 599;
const H = 278;

function blank(): Uint8Array {
  // Bright gameplay behind the card: luma well above the dark threshold.
  return new Uint8Array(W * H * 3).fill(0);
}

function fill(
  frame: Uint8Array,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let y = Math.max(0, y1); y < Math.min(H, y2); y++) {
    for (let x = Math.max(0, x1); x < Math.min(W, x2); x++) {
      const i = (y * W + x) * 3;
      frame[i] = r;
      frame[i + 1] = g;
      frame[i + 2] = b;
    }
  }
}

function background(frame: Uint8Array): void {
  fill(frame, 0, 0, W, H, 90, 150, 210);
}

/**
 * Draw one measured kill card: capsule 512x53 at x=18, icon block 30..128,
 * white text blocks starting at `textStart`.  The capsule's top and bottom
 * borders stay solid; the text band breaks the dark fill exactly like the
 * real UI does.
 */
function drawCard(
  frame: Uint8Array,
  y1: number,
  textStart: number,
  textEnd = 500,
  step = 16,
  width = 9,
): void {
  fill(frame, 18, y1, 530, y1 + 53, 36, 36, 36);
  fill(frame, 30, y1 + 12, 80, y1 + 42, 245, 245, 245); // white squid
  fill(frame, 84, y1 + 12, 128, y1 + 42, 240, 170, 40); // ink hand
  for (let x = textStart; x + width <= textEnd; x += step) {
    fill(frame, x, y1 + 14, x + width, y1 + 40, 250, 250, 250);
  }
}

function detect(frame: Uint8Array) {
  return detectFeedCards({ data: frame, width: W, height: H });
}

Deno.test("detects one kill card and returns a dynamic text ROI", () => {
  const frame = blank();
  background(frame);
  // Long Latin name: measured text left edge is card_x1 + 121 (local 139).
  drawCard(frame, 199, 139);
  const cards = detect(frame);
  assertEquals(cards.length, 1);
  const card = cards[0];
  assertEquals(card.x1, 18);
  assertEquals(card.x2, 529);
  assertEquals(card.y1, 199);
  assertEquals(card.y2, 251);
  // The ROI must start at the icon's right edge, never at the fixed 855
  // column (local 169) that clipped `击`.
  assertEquals(card.textX1 <= 139, true);
  assertEquals(card.textX1 >= 125, true);
  assertEquals(card.textX2 >= 510, true);
  assertEquals(card.fingerprint.patch.length, 64 * 8);
  assertEquals(
    Math.max(...card.fingerprint.patch) -
        Math.min(...card.fingerprint.patch) >
      0,
    true,
  );
});

Deno.test("short names still get the same icon-based ROI", () => {
  const frame = blank();
  background(frame);
  // 击倒了A！ starts around local 261; the ROI must not depend on the text.
  drawCard(frame, 199, 261, 340);
  const cards = detect(frame);
  assertEquals(cards.length, 1);
  assertEquals(cards[0].textX1 <= 139, true);
});

Deno.test("the perceptual fingerprint survives a 17 px shift", () => {
  const first = blank();
  background(first);
  drawCard(first, 199, 139);
  const second = blank();
  background(second);
  drawCard(second, 216, 139);
  const a = detect(first)[0];
  const b = detect(second)[0];
  assertEquals(cardSimilarity(a.fingerprint, b.fingerprint) >= 0.9, true);
});

Deno.test("a different victim's fingerprint is clearly different", () => {
  const first = blank();
  background(first);
  drawCard(first, 199, 139, 500);
  const second = blank();
  background(second);
  // A different name has a different glyph rhythm, not just a different start.
  drawCard(second, 199, 139, 500, 11, 6);
  const a = detect(first)[0];
  const b = detect(second)[0];
  assertEquals(cardSimilarity(a.fingerprint, b.fingerprint) < 0.5, true);
});

Deno.test("two stacked cards are two instances one pitch apart", () => {
  const frame = blank();
  background(frame);
  drawCard(frame, 133, 139);
  drawCard(frame, 198, 139);
  const cards = detect(frame);
  assertEquals(cards.length, 2);
  assertEquals(Math.round(cards[1].yc - cards[0].yc), FEED_CARD_PITCH);
});

Deno.test("a capsule without the icon block is rejected", () => {
  const frame = blank();
  background(frame);
  // Dark capsule + bright text, but no squid/hand icon ink at all.
  fill(frame, 18, 199, 530, 252, 36, 36, 36);
  for (let x = 139; x + 9 <= 500; x += 16) {
    fill(frame, x, 213, x + 9, 239, 250, 250, 250);
  }
  assertEquals(detect(frame).length, 0);
});

Deno.test("a full-width dark background band is rejected", () => {
  const frame = blank();
  background(frame);
  fill(frame, 0, 199, W, 252, 36, 36, 36);
  for (let x = 139; x + 9 <= 500; x += 16) {
    fill(frame, x, 213, x + 9, 239, 250, 250, 250);
  }
  assertEquals(detect(frame).length, 0);
});

Deno.test("the X-map 开始地点 capsule is not a kill card", () => {
  const frame = blank();
  background(frame);
  // Measured map label: 263x93 at full-frame (832,944), i.e. local (146,154).
  fill(frame, 146, 154, 409, 247, 36, 36, 36);
  fill(frame, 156, 168, 196, 232, 120, 120, 120); // plus pad
  fill(frame, 214, 186, 300, 212, 250, 250, 250); // text
  assertEquals(detect(frame).length, 0);
});

Deno.test("a solid dark block without a bright text line is rejected", () => {
  const frame = blank();
  background(frame);
  fill(frame, 18, 199, 530, 252, 36, 36, 36);
  assertEquals(detect(frame).length, 0);
});

Deno.test("empty frame has no cards", () => {
  const frame = blank();
  background(frame);
  assertEquals(detect(frame).length, 0);
});

Deno.test("dark background bleed above a capsule preserves yc and fingerprint", () => {
  const clean = blank();
  background(clean);
  drawCard(clean, 199, 139);

  const bleed = blank();
  background(bleed);
  // 18 px of dark gameplay touching the top of the capsule merges with its
  // border, stretching the raw dark run to y=181..247 (h=67).
  fill(bleed, 0, 181, 526, 200, 32, 32, 32);
  drawCard(bleed, 199, 139);

  const a = detect(clean)[0];
  const b = detect(bleed)[0];
  assertEquals(Boolean(a && b), true);
  assertEquals(Math.abs(a.yc - b.yc) <= 1, true);
  assertEquals(cardSimilarity(a.fingerprint, b.fingerprint) >= 0.95, true);
});

Deno.test("dark background bleed below a capsule preserves yc and fingerprint", () => {
  const clean = blank();
  background(clean);
  drawCard(clean, 199, 139);

  const bleed = blank();
  background(bleed);
  drawCard(bleed, 199, 139);
  fill(bleed, 12, 250, 529, 265, 32, 32, 32);

  const a = detect(clean)[0];
  const b = detect(bleed)[0];
  assertEquals(Boolean(a && b), true);
  assertEquals(Math.abs(a.yc - b.yc) <= 1, true);
  assertEquals(cardSimilarity(a.fingerprint, b.fingerprint) >= 0.95, true);
});

Deno.test("left-edge horizontal slide-in keeps icon window out of the text", () => {
  const settled = blank();
  background(settled);
  drawCard(settled, 199, 200, 420);

  // Same capsule shifted 58 px left during slide-in (x2=471, icon partly
  // clipped off the left so the dark top run starts at x=28).
  const sliding = blank();
  background(sliding);
  fill(sliding, 28, 199, 472, 252, 36, 36, 36);
  fill(sliding, 0, 211, 58, 241, 240, 170, 40); // remaining icon ink
  for (let x = 142; x + 9 <= 362; x += 16) {
    fill(sliding, x, 213, x + 9, 239, 250, 250, 250);
  }

  const a = detect(settled)[0];
  const b = detect(sliding)[0];
  assertEquals(Boolean(a && b), true);
  assertEquals(b.iconX2 < 100, true);
  assertEquals(cardSimilarity(a.fingerprint, b.fingerprint) >= 0.85, true);
});

Deno.test("bimodal top/bottom glyph strokes keep one stable vertical centre", () => {
  // Simulate a 27 px tall CJK + Latin text line whose densest row can flip
  // between the middle stroke (y=224) and bottom bar (y=237) across frames.
  const make = (bottomBoost: number) => {
    const frame = blank();
    background(frame);
    fill(frame, 18, 199, 530, 252, 36, 36, 36);
    fill(frame, 30, 211, 80, 241, 245, 245, 245);
    fill(frame, 84, 211, 128, 241, 240, 170, 40);
    // Full 27 px glyph band (213..239), with two heavy horizontal strokes.
    for (let x = 220; x < 390; x += 14) {
      fill(frame, x, 213, x + 7, 240, 245, 245, 245);
    }
    fill(frame, 220, 224, 390, 226, 252, 252, 252);
    fill(frame, 220, 237, 390, 239, bottomBoost, bottomBoost, bottomBoost);
    return detect(frame)[0];
  };
  const midPeak = make(250);
  const botPeak = make(255);
  assertEquals(Boolean(midPeak && botPeak), true);
  assertEquals(Math.abs(midPeak.yc - botPeak.yc) <= 0.5, true);
  assertEquals(
    cardSimilarity(midPeak.fingerprint, botPeak.fingerprint) >= 0.95,
    true,
  );
});
