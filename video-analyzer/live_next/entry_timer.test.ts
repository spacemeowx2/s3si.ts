import { assert, assertEquals } from "../../dev_deps.ts";
import { CTX_H, CTX_W, OBJ_H, OBJ_W, TIMER_H, TIMER_W } from "./camera.ts";
import { entryState, timerWindow } from "./entry_timer.ts";
import { OBJECTIVE_BOX } from "./objective_score.ts";
import { Crop, TIMER } from "./ocr.ts";

const hud = { class: "hud", confidence: 0.96 } as const;

/** Pixel channels encode their position in the original FFmpeg frame. */
function pattern(x: number, y: number, width: number, height: number): Crop {
  const data = new Uint8Array(width * height * 3);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const i = (row * width + col) * 3;
      data[i] = x + col;
      data[i + 1] = y + row;
      data[i + 2] = (x + col) ^ (y + row);
    }
  }
  return new Crop(data, width, height);
}

const timer = pattern(TIMER.x1, TIMER.y1, TIMER_W, TIMER_H);
const objective = pattern(
  Math.round(OBJECTIVE_BOX.x1 * 1920),
  Math.round(OBJECTIVE_BOX.y1 * 1080),
  OBJ_W,
  OBJ_H,
);

function frame(top: number, bottom = top) {
  const context = new Uint8Array(3 * CTX_W * CTX_H);
  context.fill(90, 3 * CTX_W * top, 3 * CTX_W * (CTX_H - bottom));
  return { context, timer, objective };
}

Deno.test("inset timer preserves every native pixel across the timer / objective seam", () => {
  for (const rows of [5, 10, 14, 22, 36]) {
    const input = frame(rows);
    input.context[0] = 255; // one hot pixel in the black border
    const { crop, source, box } = timerWindow(input, hud, true);
    assertEquals(source, "inset");
    const center = (box.y1 + box.y2) / 2;
    const expectedCenter = (TIMER.y1 + TIMER.y2) / 2 * (1 - 2 * rows / CTX_H) +
      1080 * rows / CTX_H;
    assert(Math.abs(center - expectedCenter) <= 0.5);
    assertEquals(crop.width, TIMER_W);
    assertEquals(crop.height, box.y2 - box.y1);
    assertEquals(
      crop.data,
      pattern(box.x1, box.y1, crop.width, crop.height).data,
    );
  }
});

Deno.test("no timer relocation for fades, asymmetric mattes, ambiguous scenes or manual capture", () => {
  for (
    const input of [
      frame(0),
      frame(1),
      frame(14, 0),
      frame(0, 14),
      frame(14, 18),
      frame(CTX_H / 2),
    ]
  ) {
    assert(timerWindow(input, hud, true).crop === timer);
  }
  const inset = frame(14);
  for (
    const kind of [
      "menu",
      "map_open",
      "result_screen",
      "unknown",
      "finish_banner",
    ] as const
  ) {
    const window = timerWindow(inset, { ...hud, class: kind }, true);
    assert(window.crop === timer);
    assertEquals(window.box, TIMER);
  }
  assert(timerWindow(inset, { ...hud, confidence: 0.7 }, true).crop === timer);
  assert(timerWindow(inset, hud, false).crop === timer);
  const fixed = timerWindow(inset, hud, true, { dx: -10, dy: 15 });
  assert(fixed.crop === timer);
  assertEquals(fixed.box.x1, TIMER.x1 - 10);
  assertEquals(fixed.box.y1, TIMER.y1 + 15);
});

Deno.test("entry never opens from a menu, loading map, finish or result with a cached clock", () => {
  for (
    const context of ["menu", "map_open", "finish_banner", "result_screen"]
  ) {
    for (const timerValid of [false, true]) {
      for (const suppressed of [false, true]) {
        assertEquals(
          entryState(context, timerValid, suppressed, false),
          "waiting_hud",
        );
      }
    }
  }
});

Deno.test("post-menu entry still requires both the actual HUD and a trustworthy clock", () => {
  assertEquals(entryState("hud", false, true, false), "waiting_timer");
  assertEquals(entryState("unknown", true, true, false), "waiting_hud");
  assertEquals(entryState("hud", true, true, false), "confirming");
  assertEquals(entryState("hud", false, false, false), "confirming");
  assertEquals(entryState("map_open", false, false, true), "in_match");
});
