/**
 * Map / death-screen reader, trained.
 *
 * The map hides the top HUD but still carries the 4v4 state:
 *
 * - `maprow.onnx` sees every horizontal name plate at full width and answers
 *   alive / dead: the four enemy loadout rows and the four ally plates. The
 *   game draws the X across the whole plate, so a tight crop around the weapon
 *   icon only catches the middle of the stroke. The ally plates are the same
 *   UI element as an enemy row.
 *
 * The map screen itself is gated by `context.ts` (`map_open`), so no
 * `mapgate.onnx` session is loaded here.
 *
 * The anchors are the game's HUD geometry, like the top-HUD icon slots; the
 * models read the pixels. There is no template, colour threshold or diagonal
 * run rule. The enemy rows are in the same e0..e3 order as the top HUD, so the
 * roster applies each row to its own slot; the ally plates have no known slot
 * order and are reconciled by count. A row or plate the model cannot read stays
 * null and is not guessed.
 */

import { join } from "node:path";
import * as ort from "onnxruntime-node";
import { ortOptions } from "./ort_options.ts";
import { ENEMY_H, ENEMY_W, MAP_H, MAP_W } from "./camera.ts";
import type { Probs2 } from "./roster.ts";

export type MapRead = {
  /** the player's own plate is crossed out, null when the read is unsure */
  selfDead: boolean | null;
  /** crossed ally badges, 0..4 (includes self), null unless all are readable */
  deadSelf: number | null;
  /** crossed enemy loadout rows, 0..4, null unless all are readable */
  deadEnemy: number | null;
  /**
   * Per-row dead state in HUD order e0..e3, null for a row the model cannot
   * read. The rows are the same slots as the top HUD, so the roster can apply
   * them by identity instead of guessing from an aggregate count.
   */
  enemyRows: Array<boolean | null>;
  /** Soft ally-plate reads: alive / dead per plate. */
  badges: Probs2[];
  /** Soft enemy-row reads; the roster uses these. */
  rows: Probs2[];
};

type Box = { x0: number; y0: number; x1: number; y1: number };

/** Ally badge content areas in the 480x270 map crop. */
const ALLY_BOXES: Box[] = [
  { x0: 10, y0: 232, x1: 136, y1: 258 }, // self, bottom-left
  { x0: 200, y0: 6, x1: 306, y1: 29 }, // top-centre teammate card
  { x0: 10, y0: 117, x1: 136, y1: 145 }, // left
  { x0: 350, y0: 117, x1: 476, y1: 145 }, // right
];

/**
 * Enemy loadout rows in the 460x330 panel crop. The box spans the full row and
 * keeps vertical margin: the panel slides a few pixels while the map opens,
 * and the X is drawn across the whole row, not just the weapon icons.
 */
const ROW_X = 80;
const ROW_Y = 30;
const ROW_W = 340;
const ROW_H = 74;
const ROW_STEP = 70;

const PLATE_W = 192;
const PLATE_H = 42;

/**
 * Enemy rows and ally plates: a dead plate must clear `MIN_ROW_DEAD_P`; an
 * alive plate must clear `MIN_ROW_ALIVE_P`. The asymmetry is deliberate. The
 * model is trained on plates whose X is fully drawn; a fade-in frame has no
 * stroke yet and is still dead in the game state, so a weak "alive" there must
 * not close a real death. The soft reads still go to the ledger either way.
 */
const MIN_ROW_DEAD_P = 0.6;
const MIN_ROW_ALIVE_P = 0.9;

/** Crop one box and resize it to the model's input. */
function cropResize(
  src: Uint8Array,
  sw: number,
  box: Box,
  dw: number,
  dh: number,
): Uint8Array {
  const bw = box.x1 - box.x0;
  const bh = box.y1 - box.y0;
  const out = new Uint8Array(dw * dh * 3);
  for (let y = 0; y < dh; y++) {
    const sy = box.y0 +
      Math.max(0, Math.min(bh - 1, (y + 0.5) * bh / dh - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(box.y1 - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = box.x0 +
        Math.max(0, Math.min(bw - 1, (x + 0.5) * bw / dw - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(box.x1 - 1, x0 + 1);
      const fx = sx - x0;
      const p00 = (y0 * sw + x0) * 3;
      const p01 = (y0 * sw + x1) * 3;
      const p10 = (y1 * sw + x0) * 3;
      const p11 = (y1 * sw + x1) * 3;
      const o = (y * dw + x) * 3;
      for (let c = 0; c < 3; c++) {
        const top = src[p00 + c] * (1 - fx) + src[p01 + c] * fx;
        const bottom = src[p10 + c] * (1 - fx) + src[p11 + c] * fx;
        out[o + c] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return out;
}

/** Softmax over one row of logits. */
function softmax(logits: Float32Array, base: number, n: number): number[] {
  let max = -Infinity;
  for (let i = 0; i < n; i++) max = Math.max(max, logits[base + i]);
  let sum = 0;
  const p = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    p[i] = Math.exp(logits[base + i] - max);
    sum += p[i];
  }
  for (let i = 0; i < n; i++) p[i] /= sum;
  return p;
}

/** alive / dead for one name plate, null when the model is not sure. */
function rowState(p: number[]): boolean | null {
  if (p[1] >= MIN_ROW_DEAD_P) return true;
  if (p[0] >= MIN_ROW_ALIVE_P) return false;
  return null;
}

export class MapScreenReader {
  #rows: ort.InferenceSession;

  private constructor(rows: ort.InferenceSession) {
    this.#rows = rows;
  }

  static async create(modelsDir: string): Promise<MapScreenReader> {
    // The live team path gates the map with `context.ts` (`map_open`); this
    // reader only pays for the plate/row model.
    const options = ortOptions();
    const rows = await ort.InferenceSession.create(
      join(modelsDir, "maprow.onnx"),
      options,
    );
    return new MapScreenReader(rows);
  }

  /** Read the four ally plates and four enemy rows with the plate model. */
  async read(map: Uint8Array, enemies: Uint8Array): Promise<MapRead | null> {
    if (map.length !== MAP_W * MAP_H * 3) return null;
    if (enemies.length !== ENEMY_W * ENEMY_H * 3) return null;

    const plateInput = new Float32Array(8 * 3 * PLATE_H * PLATE_W);
    const platePlane = PLATE_H * PLATE_W;
    for (let i = 0; i < 8; i++) {
      const crop = i < 4
        ? cropResize(map, MAP_W, ALLY_BOXES[i], PLATE_W, PLATE_H)
        : cropResize(
          enemies,
          ENEMY_W,
          {
            x0: ROW_X,
            y0: ROW_Y + (i - 4) * ROW_STEP,
            x1: ROW_X + ROW_W,
            y1: ROW_Y + (i - 4) * ROW_STEP + ROW_H,
          },
          PLATE_W,
          PLATE_H,
        );
      const base = i * 3 * platePlane;
      for (let p = 0; p < platePlane; p++) {
        plateInput[base + p] = crop[p * 3] / 255;
        plateInput[base + platePlane + p] = crop[p * 3 + 1] / 255;
        plateInput[base + 2 * platePlane + p] = crop[p * 3 + 2] / 255;
      }
    }

    const out = await this.#rows.run({
      input: new ort.Tensor("float32", plateInput, [
        8,
        3,
        PLATE_H,
        PLATE_W,
      ]),
    });

    const logits = out.logits.data as Float32Array;
    const badgeProbs: Probs2[] = [];
    const rowProbs: Probs2[] = [];
    const badges: Array<boolean | null> = [];
    const rows: Array<boolean | null> = [];
    for (let i = 0; i < 8; i++) {
      const p = softmax(logits, i * 2, 2);
      const probs = { alive: p[0], dead: p[1] };
      if (i < 4) {
        badgeProbs.push(probs);
        badges.push(rowState(p));
      } else {
        rowProbs.push(probs);
        rows.push(rowState(p));
      }
    }
    const allBadges = badges.every((b) => b !== null);
    const allRows = rows.every((r) => r !== null);
    const read: MapRead = {
      selfDead: badges[0],
      deadSelf: allBadges ? badges.filter(Boolean).length : null,
      deadEnemy: allRows ? rows.filter(Boolean).length : null,
      enemyRows: rows,
      badges: badgeProbs,
      rows: rowProbs,
    };
    const useful = read.selfDead !== null || read.deadSelf !== null ||
      read.deadEnemy !== null;
    return useful ? read : null;
  }
}
