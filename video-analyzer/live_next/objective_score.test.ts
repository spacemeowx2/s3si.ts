import { assertEquals } from "../../dev_deps.ts";
import { Crop } from "./ocr.ts";
import {
  digitRows,
  objectiveCropSize,
  type ObjectiveRaw,
  ObjectiveScoreTracker,
  otsuThreshold,
  readObjectiveCrop,
} from "./objective_score.ts";

const CROP = objectiveCropSize();

function blankCrop(width = CROP.width, height = CROP.height): Crop {
  return new Crop(new Uint8Array(width * height * 3), width, height);
}

function paintRect(
  crop: Crop,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  for (let yy = y; yy < y + h; yy++) {
    for (let xx = x; xx < x + w; xx++) {
      const i = (yy * crop.width + xx) * 3;
      crop.data[i] = 255;
      crop.data[i + 1] = 255;
      crop.data[i + 2] = 255;
    }
  }
}

function raw(
  my: number,
  enemy: number,
  extra: Partial<ObjectiveRaw> = {},
): ObjectiveRaw {
  return { myRemaining: my, enemyRemaining: enemy, confidence: 0.99, ...extra };
}

function seed(tracker: ObjectiveScoreTracker, my = 100, enemy = 100): void {
  tracker.update(0, raw(my, enemy), 1);
  tracker.update(0.2, raw(my, enemy), 1);
  tracker.update(0.4, raw(my, enemy), 1);
}

Deno.test("objective starts null and stays null without a HUD read (Turf War)", () => {
  const tracker = new ObjectiveScoreTracker();
  assertEquals(tracker.update(0, null, 1), null);
  assertEquals(tracker.update(1, null, 1), null);
  assertEquals(tracker.state, null);
});

Deno.test("objective seeds only after three agreeing reads", () => {
  const tracker = new ObjectiveScoreTracker();
  assertEquals(tracker.update(0, raw(100, 100), 1), null);
  assertEquals(tracker.update(0.2, raw(100, 100), 1), null);
  assertEquals(tracker.update(0.4, raw(100, 100), 1)?.myRemaining, 100);
  assertEquals(tracker.state?.enemyRemaining, 100);
  assertEquals(tracker.state?.myLead, 0);
});

Deno.test("objective enforces the monotonic counter and rejects an increase", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 50, 100);
  // 50 -> 49 becomes visible on the second agreeing read.
  assertEquals(tracker.update(0.6, raw(49, 100), 1)?.myRemaining, 50);
  assertEquals(tracker.update(0.8, raw(49, 100), 1)?.myRemaining, 49);
  // A later higher pair is a misread, not a real counter.
  tracker.update(1.0, raw(60, 100), 1);
  tracker.update(1.2, raw(60, 100), 1);
  tracker.update(1.4, raw(60, 100), 1);
  assertEquals(tracker.state?.myRemaining, 49);
});

Deno.test("objective ignores an implausible drop on a continuously readable HUD", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 50, 100);
  // A 50 -> 0 drop in one tick is a segmentation slip (100 -> 0 in the wild).
  for (let i = 0; i < 4; i++) {
    tracker.update(0.6 + i * 0.2, raw(0, 100), 1);
  }
  assertEquals(tracker.state?.myRemaining, 50);
});

Deno.test("objective accepts a large drop after an occlusion gap", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 100, 100);
  // X-map / death cam: the HUD is gone, the last score is held.
  tracker.update(1.0, null, 1);
  tracker.update(2.0, null, 1);
  assertEquals(tracker.state?.myRemaining, 100);
  // After the HUD returns, a real jump needs two agreeing reads.
  tracker.update(3.0, raw(40, 80), 1);
  const state = tracker.update(3.2, raw(40, 80), 1);
  assertEquals(state?.myRemaining, 40);
  assertEquals(state?.enemyRemaining, 80);
  assertEquals(state?.myLead, 40);
});

Deno.test("objective holds the score across null reads", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 34, 68);
  assertEquals(tracker.state?.myLead, 34);
  for (let i = 0; i < 10; i++) tracker.update(1 + i, null, 1);
  assertEquals(tracker.state?.myRemaining, 34);
  assertEquals(tracker.state?.enemyRemaining, 68);
  assertEquals(tracker.state?.myLead, 34);
});

Deno.test("objective lead is enemy minus my remaining (both signs)", () => {
  const ahead = new ObjectiveScoreTracker();
  seed(ahead, 34, 68);
  assertEquals(ahead.state?.myLead, 34);
  const behind = new ObjectiveScoreTracker();
  seed(behind, 68, 34);
  assertEquals(behind.state?.myLead, -34);
});

Deno.test("objective resets on a new pipeline session", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 34, 68);
  assertEquals(tracker.update(1, null, 2), null);
  assertEquals(tracker.state, null);
  tracker.update(1.2, raw(100, 100), 2);
  tracker.update(1.4, raw(100, 100), 2);
  assertEquals(
    tracker.update(1.6, raw(100, 100), 2)?.myRemaining,
    100,
  );
});

Deno.test("objective detects a 100/100 reset when the HMM session did not split", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 20, 90);
  tracker.update(1, raw(100, 100), 1);
  tracker.update(1.2, raw(100, 100), 1);
  assertEquals(tracker.state?.myRemaining, 20);
  assertEquals(tracker.update(1.4, raw(100, 100), 1)?.myRemaining, 100);
  assertEquals(tracker.state?.enemyRemaining, 100);
});

Deno.test("objective penalties are optional, bounded and debounced", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 50, 100);
  tracker.update(0.6, raw(50, 100, { myPenalty: 39 }), 1);
  assertEquals(tracker.state?.myPenalty, undefined);
  assertEquals(
    tracker.update(0.8, raw(50, 100, { myPenalty: 39 }), 1)?.myPenalty,
    39,
  );
  // Out-of-range values are ignored, and the last valid pill survives.
  tracker.update(1.0, raw(50, 100, { myPenalty: 120 }), 1);
  tracker.update(1.2, raw(50, 100, { myPenalty: 120 }), 1);
  assertEquals(tracker.state?.myPenalty, 39);
});

Deno.test("objective clears a penalty only after three clean reads", () => {
  const tracker = new ObjectiveScoreTracker();
  seed(tracker, 50, 100);
  tracker.update(0.6, raw(50, 100, { enemyPenalty: 12 }), 1);
  tracker.update(0.8, raw(50, 100, { enemyPenalty: 12 }), 1);
  assertEquals(tracker.state?.enemyPenalty, 12);
  tracker.update(1.0, raw(50, 100), 1);
  tracker.update(1.2, raw(50, 100), 1);
  assertEquals(tracker.state?.enemyPenalty, 12);
  tracker.update(1.4, raw(50, 100), 1);
  assertEquals(tracker.state?.enemyPenalty, undefined);
});

Deno.test("objective accumulates the mode icon vote", () => {
  const tracker = new ObjectiveScoreTracker();
  tracker.update(0, raw(100, 100, { mode: "tower" }), 1);
  assertEquals(tracker.state?.mode ?? "unknown", "unknown");
  tracker.update(0.2, raw(100, 100, { mode: "tower" }), 1);
  tracker.update(0.4, raw(100, 100, { mode: "tower" }), 1);
  assertEquals(tracker.state?.mode, "tower");
});

Deno.test("readObjectiveCrop decodes both counters and a two-digit penalty", async () => {
  const crop = blankCrop();
  // Left penalty pill: + 39, matching the measured 1080p geometry.
  const px = Math.round(0.211 * crop.width);
  const py = Math.round(0.458 * crop.height);
  paintRect(crop, px + 34, py + 16, 21, 19); // plus
  paintRect(crop, px + 56, py + 11, 17, 28); // 3
  paintRect(crop, px + 77, py + 11, 16, 28); // 9
  const mainValues = ["50", "100"];
  const seenWidths: number[] = [];
  const parsed = await readObjectiveCrop(crop, (line) => {
    seenWidths.push(line.width);
    if (line.width < 80) {
      return Promise.resolve({ text: "39", confidence: 0.99 });
    }
    return Promise.resolve({
      text: mainValues.shift() ?? "0",
      confidence: 0.99,
    });
  });
  assertEquals(parsed !== null, true);
  assertEquals(parsed!.myRemaining, 50);
  assertEquals(parsed!.enemyRemaining, 100);
  assertEquals(parsed!.myPenalty, 39);
  assertEquals(parsed!.enemyPenalty, undefined);
  // Two wide main crops plus one narrow penalty crop; the empty right pill is
  // rejected before the recognizer.
  assertEquals(seenWidths.filter((w) => w >= 80).length, 2);
  assertEquals(seenWidths.filter((w) => w < 80).length, 1);
});

Deno.test("readObjectiveCrop follows the auto-layout HUD offset", async () => {
  const crop = blankCrop();
  const offset = { dx: 12, dy: -9 };
  const px = Math.round(0.211 * crop.width) + offset.dx;
  const py = Math.round(0.458 * crop.height) + offset.dy;
  paintRect(crop, px + 34, py + 16, 21, 19); // plus
  paintRect(crop, px + 56, py + 11, 17, 28); // 3
  paintRect(crop, px + 77, py + 11, 16, 28); // 9
  const mains = ["34", "68"];
  const parsed = await readObjectiveCrop(crop, (line) => {
    if (line.width < 80) {
      return Promise.resolve({ text: "39", confidence: 0.99 });
    }
    return Promise.resolve({
      text: mains.shift() ?? "0",
      confidence: 0.99,
    });
  }, offset);
  assertEquals(parsed?.myRemaining, 34);
  assertEquals(parsed?.enemyRemaining, 68);
  assertEquals(parsed?.myPenalty, 39);
});

Deno.test("objective uses the pre-battle rule hint and clears on Turf War", () => {
  const tracker = new ObjectiveScoreTracker();
  tracker.setHint("rainmaker");
  seed(tracker, 50, 100);
  assertEquals(tracker.state?.mode, "rainmaker");
  // A HUD icon vote cannot override the rule latch.
  tracker.update(0.6, raw(49, 100, { mode: "tower" }), 1);
  tracker.update(0.8, raw(49, 100, { mode: "tower" }), 1);
  assertEquals(tracker.state?.mode, "rainmaker");
  tracker.setHint("turf");
  assertEquals(tracker.state, null);
  assertEquals(tracker.update(1.0, raw(48, 100), 1), null);
});

Deno.test("readObjectiveCrop falls back to the lower leaf-plate HUD", async () => {
  const crop = blankCrop();
  let parsedCall = 0;
  const parsed = await readObjectiveCrop(crop, (line) => {
    // Standard bands are ~58 px tall and fail; the lower leaf plates are
    // ~38 px tall and are read on the retry.
    if (line.height > 40) {
      return Promise.resolve({ text: "", confidence: 0 });
    }
    const text = parsedCall === 0 ? "83" : "92";
    parsedCall++;
    return Promise.resolve({ text, confidence: 0.95 });
  });
  assertEquals(parsed?.myRemaining, 83);
  assertEquals(parsed?.enemyRemaining, 92);
});

Deno.test("readObjectiveCrop rejects an out-of-range counter", async () => {
  const crop = blankCrop();
  const parsed = await readObjectiveCrop(crop, () =>
    Promise.resolve({
      text: "180",
      confidence: 0.99,
    }));
  assertEquals(parsed, null);
});

Deno.test("readObjectiveCrop returns null for scene noise", async () => {
  const crop = blankCrop();
  const parsed = await readObjectiveCrop(crop, () =>
    Promise.resolve({
      text: "",
      confidence: 0,
    }));
  assertEquals(parsed, null);
});

Deno.test("otsuThreshold splits a two-level plane", () => {
  const gray = new Uint8Array(64 * 64);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      gray[y * 64 + x] = x < 32 ? 40 : 220;
    }
  }
  const threshold = otsuThreshold(gray);
  assertEquals(threshold > 40 && threshold < 220, true);
});

Deno.test("digitRows finds a three-glyph row and ignores a short label", () => {
  const width = 140;
  const height = 70;
  const gray = new Uint8Array(width * height);
  const draw = (x: number, y: number, w: number, h: number, value: number) => {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        gray[yy * width + xx] = value;
      }
    }
  };
  draw(10, 2, 20, 12, 255); // label fragment, too short
  draw(20, 25, 20, 40, 255);
  draw(48, 25, 22, 40, 255);
  draw(78, 25, 20, 40, 255);
  const rows = digitRows(gray, width, height);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].comps.length, 3);
});
