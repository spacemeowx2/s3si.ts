/**
 * Pre-session timer location. A centred, scaled-down game in an OBS canvas
 * moves the clock below the nominal crop. The ordinary icon calibration is
 * deliberately unavailable until a session has started. Use the black rows
 * visible in the existing context thumbnail to locate the real timer while
 * retaining the normal OCR and session confidence requirements.
 */
import { type CameraFrame, CTX_H, CTX_W } from "./camera.ts";
import type { ContextClass } from "./context.ts";
import type { LayoutOffset } from "./layout.ts";
import { OBJECTIVE_BOX } from "./objective_score.ts";
import { type Box, Crop, TIMER } from "./ocr.ts";

const REF_W = 1920;
const REF_H = 1080;
const OBJ_X = Math.round(OBJECTIVE_BOX.x1 * REF_W);
const OBJ_Y = Math.round(OBJECTIVE_BOX.y1 * REF_H);

/** Ignore tiny capture edges and fades with less than 75% picture left. */
function insetFraction(context: Uint8Array): number {
  const limit = Math.floor(CTX_H / 8);
  const edge = (bottom: boolean) => {
    for (let row = 0; row <= limit; row++) {
      const y = bottom ? CTX_H - 1 - row : row;
      let bright = 0;
      // Sample 64 columns. Tolerate codec noise and an occasional hot pixel.
      for (let x = 0; x < CTX_W; x += 8) {
        const i = 3 * (y * CTX_W + x);
        if (Math.max(context[i], context[i + 1], context[i + 2]) > 24) {
          if (++bright >= 5) return row;
        }
      }
    }
    return 0;
  };
  const top = edge(false);
  if (top < 4) return 0;
  const bottom = edge(true);
  if (bottom < 4 || Math.abs(top - bottom) > 1) return 0;
  return (top + bottom) / (2 * CTX_H);
}

type TimerWindow = { crop: Crop; box: Box; source: "nominal" | "inset" };

export function timerWindow(
  frame: Pick<CameraFrame, "timer" | "objective" | "context">,
  prediction: { class: ContextClass; confidence: number },
  autoLayout: boolean,
  fixed?: LayoutOffset,
): TimerWindow {
  if (fixed) {
    // Match the fixed translation and clamping already applied by ffmpeg.
    const { width, height } = frame.timer;
    const x1 = Math.max(
      0,
      Math.min(REF_W - width, TIMER.x1 + Math.round(fixed.dx)),
    );
    const y1 = Math.max(
      0,
      Math.min(REF_H - height, TIMER.y1 + Math.round(fixed.dy)),
    );
    return {
      crop: frame.timer,
      box: { x1, y1, x2: x1 + width, y2: y1 + height },
      source: "nominal",
    };
  }
  const inset = autoLayout && prediction.class === "hud" &&
      prediction.confidence >= 0.85
    ? insetFraction(frame.context)
    : 0;
  const nominal: TimerWindow = {
    crop: frame.timer,
    box: TIMER,
    source: "nominal",
  };
  if (!inset) return nominal;

  // Both original-resolution crops contain the timer's columns. They overlap
  // vertically, so we can restore the shifted plate without asking ffmpeg for
  // another stream, resizing text from the thumbnail, or changing icon crops.
  const shift = (y: number) => Math.round(REF_H * inset + y * (1 - 2 * inset));
  const box = { ...TIMER, y1: shift(TIMER.y1), y2: shift(TIMER.y2) };
  const width = box.x2 - box.x1;
  const height = box.y2 - box.y1;
  const objective = frame.objective;
  if (
    OBJ_X > box.x1 || OBJ_X + objective.width < box.x2 ||
    OBJ_Y > TIMER.y2 || OBJ_Y + objective.height < box.y2
  ) return nominal;
  const data = new Uint8Array(width * height * 3);
  for (let y = box.y1; y < box.y2; y++) {
    const above = y < TIMER.y2;
    const crop = above ? frame.timer : objective;
    const row = y - (above ? TIMER.y1 : OBJ_Y);
    const col = above ? 0 : box.x1 - OBJ_X;
    const start = (row * crop.width + col) * 3;
    data.set(
      crop.data.subarray(start, start + width * 3),
      (y - box.y1) * width * 3,
    );
  }
  return { crop: new Crop(data, width, height), box, source: "inset" };
}

export type EntryState =
  | "waiting_hud"
  | "waiting_timer"
  | "confirming"
  | "in_match";

/** A finish banner can carry hud=true. It must never start a new game. */
export function entryState(
  context: string | undefined,
  timerValid: boolean,
  suppressed: boolean,
  sessionOpen: boolean,
): EntryState {
  if (sessionOpen) return "in_match";
  if (context === "hud") {
    return suppressed && !timerValid ? "waiting_timer" : "confirming";
  }
  // An unknown frame can follow a readable HUD before the two-frame confirm.
  if (context === "unknown" && !suppressed && timerValid) return "confirming";
  return "waiting_hud";
}
