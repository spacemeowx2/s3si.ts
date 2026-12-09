/**
 * OBS overlay module layout.
 *
 * The overlay HTML positions its panels with fixed CSS coordinates. A streamer
 * may want the same data somewhere else, larger, or hidden: the game HUD, face
 * cam and chat compete for the same 1920x1080 frame.
 *
 * The GUI's layout editor writes this document through `POST /layout.json`;
 * every overlay (OBS browser source, browser preview) polls it and applies the
 * transforms. Coordinates are offsets from the CSS default, in nominal
 * 1920x1080 pixels, so a layout keeps working across overlay revisions that
 * only change default positions.
 */

import {
  DEFAULT_POST_MATCH_LINGER_SEC,
  normalizePostMatchLingerSec,
} from "./post-match-linger.ts";

export const OVERLAY_MODULE_IDS = [
  "score",
  "team",
  "victims",
  "chart",
  "multi",
] as const;

export type OverlayModuleId = (typeof OVERLAY_MODULE_IDS)[number];

/** Per-module offset, scale and visibility, all relative to the CSS default. */
export type OverlayModuleLayout = {
  x: number;
  y: number;
  scale: number;
  visible: boolean;
};

export type OverlayLayout = {
  version: 1;
  modules: Record<OverlayModuleId, OverlayModuleLayout>;
  /**
   * Keep the final stats panel on screen for this many seconds after a battle
   * ends. `0` restores the old immediate-hide behavior.
   */
  postMatchLingerSec: number;
};

export const OVERLAY_LAYOUT_VERSION = 1;
export const MIN_OVERLAY_SCALE = 0.4;
export const MAX_OVERLAY_SCALE = 3;
export const OVERLAY_OFFSET_LIMIT_X = 1920;
export const OVERLAY_OFFSET_LIMIT_Y = 1080;
export {
  DEFAULT_POST_MATCH_LINGER_SEC,
  MAX_POST_MATCH_LINGER_SEC,
  MIN_POST_MATCH_LINGER_SEC,
} from "./post-match-linger.ts";

export function defaultOverlayLayout(): OverlayLayout {
  const modules = {} as Record<OverlayModuleId, OverlayModuleLayout>;
  for (const id of OVERLAY_MODULE_IDS) {
    modules[id] = { x: 0, y: 0, scale: 1, visible: true };
  }
  return {
    version: OVERLAY_LAYOUT_VERSION,
    modules,
    postMatchLingerSec: DEFAULT_POST_MATCH_LINGER_SEC,
  };
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function sanitizeModule(input: unknown): OverlayModuleLayout {
  const raw = input && typeof input === "object"
    ? input as Record<string, unknown>
    : {};
  return {
    x: Math.round(
      clamp(
        finiteOr(raw.x, 0),
        -OVERLAY_OFFSET_LIMIT_X,
        OVERLAY_OFFSET_LIMIT_X,
      ),
    ),
    y: Math.round(
      clamp(
        finiteOr(raw.y, 0),
        -OVERLAY_OFFSET_LIMIT_Y,
        OVERLAY_OFFSET_LIMIT_Y,
      ),
    ),
    scale: Math.round(
      clamp(
        finiteOr(raw.scale, 1),
        MIN_OVERLAY_SCALE,
        MAX_OVERLAY_SCALE,
      ) * 100,
    ) / 100,
    visible: raw.visible !== false,
  };
}

/**
 * Accepts anything that survived JSON parsing and returns a complete layout.
 * Missing modules keep their defaults, unknown modules are dropped, and every
 * number is clamped so a hand-edited file cannot push a panel off to infinity.
 */
export function sanitizeOverlayLayout(input: unknown): OverlayLayout {
  const out = defaultOverlayLayout();
  if (!input || typeof input !== "object") return out;
  out.postMatchLingerSec = normalizePostMatchLingerSec(
    (input as { postMatchLingerSec?: unknown }).postMatchLingerSec,
  );
  const modules = (input as { modules?: unknown }).modules;
  if (!modules || typeof modules !== "object") return out;
  const record = modules as Record<string, unknown>;
  for (const id of OVERLAY_MODULE_IDS) {
    if (id in record) out.modules[id] = sanitizeModule(record[id]);
  }
  return out;
}

/** Parses a persisted layout, falling back to defaults for missing/corrupt files. */
export function parseOverlayLayout(
  text: string | null | undefined,
): OverlayLayout {
  if (!text) return defaultOverlayLayout();
  try {
    return sanitizeOverlayLayout(JSON.parse(text));
  } catch {
    return defaultOverlayLayout();
  }
}
