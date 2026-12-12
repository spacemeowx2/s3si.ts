/**
 * Nominal 1920x1080 kill-feed geometry, in one module with no model or
 * `onnxruntime-node` import.
 *
 * Both the live camera composite (`camera.ts`) and the model-free
 * `live:trace` diagnostic (`live_trace.ts`) crop exactly this rectangle, so a
 * future calibration change cannot silently make the trace describe a
 * different region than the pipeline it is supposed to explain.
 */
export type FeedCropBox = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

/** Bottom-centre kill-feed crop in nominal 1920x1080 space. */
export const KILLFEED: FeedCropBox = {
  x1: 686,
  y1: 790,
  x2: 1285,
  y2: 1068,
};

/** Four feed cards; the card pitch is ~60 px, so a quad kill stacks four. */
export const FEED_W = KILLFEED.x2 - KILLFEED.x1;
export const FEED_H = KILLFEED.y2 - KILLFEED.y1;
