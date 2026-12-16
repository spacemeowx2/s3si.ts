/**
 * Deno port of the Splatoon 3 UI OCR needed by the live path.
 *
 * The offline Python module recognition/ is the reference: same geometry, white
 * line finder, PP-OCR CTC heads, game-font digit classifier, closed-set roster
 * matching and parsers.  No Python is called here.
 */

import * as ort from "onnxruntime-node";
import { detectFeedCards, type FeedCard } from "./feed_cards.ts";
import { KILLFEED } from "./feed_geometry.ts";
import { editDistance, normalizeName } from "./text.ts";

export type Box = { x1: number; y1: number; x2: number; y2: number };

/**
 * UI language of the game.  The multilingual PP-OCRv5 head reads all of them;
 * only the kill-feed / death-banner grammar differs.  `zh-Hans` stays the
 * default so existing Chinese recordings keep their exact behaviour.
 */
export type UiLang = "zh-Hans" | "zh-Hant" | "ja" | "en";
export type UiLangOption = UiLang | "auto";

/** Parse a `--ui-lang` value (or an environment/UI setting). */
export function parseUiLangOption(
  value: string | null | undefined,
): UiLangOption {
  const raw = (value ?? "").trim().toLowerCase();
  if (!raw) return "zh-Hans";
  if (raw === "auto") return "auto";
  if (raw === "zh-hans" || raw === "zh_cn" || raw === "zh" || raw === "cn") {
    return "zh-Hans";
  }
  if (raw === "zh-hant" || raw === "zh_tw" || raw === "tw") return "zh-Hant";
  if (raw === "ja" || raw === "jp" || raw === "ja-jp") return "ja";
  if (raw === "en" || raw === "en-us" || raw === "en-gb") return "en";
  throw new Error(
    `unsupported --ui-lang ${value}: use zh-Hans, zh-Hant, ja, en or auto`,
  );
}

export const TIMER: Box = { x1: 878, y1: 34, x2: 1048, y2: 104 };
export const RESPAWN: Box = { x1: 1570, y1: 952, x2: 1905, y2: 1042 };
export const DEATH: Box = { x1: 745, y1: 285, x2: 1175, y2: 515 };
export { KILLFEED };
export const KILLFEED_TEXT: Box = { x1: 855, y1: 790, x2: 1285, y2: 1068 };
/**
 * Localized (ja/en) feed text starts at x≈816 in the real 1920x1080
 * recordings; 800 keeps a margin without reaching the weapon icon.
 */
export const KILLFEED_TEXT_LOCALIZED_X1 = 800 - KILLFEED.x1;

const REF_W = 1920;
const REF_H = 1080;

export class Crop {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  #gray: Uint8Array | null = null;

  constructor(data: Uint8Array, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }

  static fromFrame(
    frame: Uint8Array,
    frameW: number,
    frameH: number,
    box: Box,
  ): Crop {
    const sx = frameW / REF_W;
    const sy = frameH / REF_H;
    const x1 = Math.max(0, Math.round(box.x1 * sx));
    const y1 = Math.max(0, Math.round(box.y1 * sy));
    const x2 = Math.min(frameW, Math.max(x1 + 1, Math.round(box.x2 * sx)));
    const y2 = Math.min(frameH, Math.max(y1 + 1, Math.round(box.y2 * sy)));
    return Crop.fromRegion(frame, frameW, x1, y1, x2, y2);
  }

  static fromRegion(
    source: Uint8Array,
    sourceW: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): Crop {
    const width = x2 - x1;
    const height = y2 - y1;
    const data = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      const sourceStart = ((y1 + y) * sourceW + x1) * 3;
      data.set(
        source.subarray(sourceStart, sourceStart + width * 3),
        y * width * 3,
      );
    }
    return new Crop(data, width, height);
  }

  static fromGray(gray: Uint8Array, width: number, height: number): Crop {
    const data = new Uint8Array(width * height * 3);
    for (let i = 0, p = 0; i < gray.length; i++, p += 3) {
      data[p] = gray[i];
      data[p + 1] = gray[i];
      data[p + 2] = gray[i];
    }
    return new Crop(data, width, height);
  }

  gray(): Uint8Array {
    if (this.#gray) return this.#gray;
    const out = new Uint8Array(this.width * this.height);
    // Crop data is BGR (ffmpeg rawvideo); OpenCV's BGR2GRAY weights red 0.299,
    // green 0.587, blue 0.114.  Weighting the first byte would invert red and
    // blue and destroy the white-text threshold on warm HUD colours.
    for (let i = 0, p = 0; i < this.data.length; i += 3, p++) {
      out[p] =
        (299 * this.data[i + 2] + 587 * this.data[i + 1] + 114 * this.data[i] +
            500) / 1000 | 0;
    }
    this.#gray = out;
    return out;
  }

  sub(x1: number, y1: number, x2: number, y2: number): Crop {
    return Crop.fromRegion(this.data, this.width, x1, y1, x2, y2);
  }
}

function whiteMask(crop: Crop, threshold: number): Uint8Array {
  const gray = crop.gray();
  const mask = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) mask[i] = gray[i] >= threshold ? 1 : 0;
  return mask;
}

export function findTextLines(
  crop: Crop,
  opts: {
    threshold?: number;
    minRowPixels?: number;
    mergeGap?: number;
    minHeight?: number;
    maxLines?: number;
  } = {},
): Box[] {
  const threshold = opts.threshold ?? 190;
  const minRowPixels = opts.minRowPixels ?? 3;
  const mergeGap = opts.mergeGap ?? 4;
  const minHeight = opts.minHeight ?? 8;
  const maxLines = opts.maxLines ?? 8;
  const mask = whiteMask(crop, threshold);
  const rows = new Uint32Array(crop.height);
  for (let y = 0; y < crop.height; y++) {
    let count = 0;
    for (let x = 0; x < crop.width; x++) count += mask[y * crop.width + x];
    rows[y] = count;
  }
  const runs: Array<[number, number]> = [];
  let start = -1;
  for (let y = 0; y < crop.height; y++) {
    const active = rows[y] >= minRowPixels;
    if (active && start < 0) start = y;
    if (!active && start >= 0) {
      runs.push([start, y - 1]);
      start = -1;
    }
  }
  if (start >= 0) runs.push([start, crop.height - 1]);
  const merged: Array<[number, number]> = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && run[0] - last[1] <= mergeGap) last[1] = run[1];
    else merged.push([...run]);
  }
  const lines: Box[] = [];
  for (const [y1, y2] of merged) {
    if (y2 - y1 + 1 < minHeight) continue;
    let minX = crop.width;
    let maxX = -1;
    for (let y = y1; y <= y2; y++) {
      for (let x = 0; x < crop.width; x++) {
        if (mask[y * crop.width + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
    }
    if (maxX < 0) continue;
    lines.push({ x1: minX, y1, x2: maxX + 1, y2: y2 + 1 });
    if (lines.length >= maxLines) break;
  }
  return lines;
}

/** Box/area resample, matching cv2.INTER_AREA for downscaling glyphs. */
function resizeAreaGray(
  source: Uint8Array,
  width: number,
  height: number,
  targetW: number,
  targetH: number,
): Uint8Array {
  const out = new Uint8Array(targetW * targetH);
  const scaleX = width / targetW;
  const scaleY = height / targetH;
  for (let y = 0; y < targetH; y++) {
    const sy0 = y * scaleY;
    const sy1 = Math.min(height, (y + 1) * scaleY);
    const y0 = Math.floor(sy0);
    const y1 = Math.min(height, Math.ceil(sy1));
    for (let x = 0; x < targetW; x++) {
      const sx0 = x * scaleX;
      const sx1 = Math.min(width, (x + 1) * scaleX);
      const x0 = Math.floor(sx0);
      const x1 = Math.min(width, Math.ceil(sx1));
      let sum = 0;
      let weight = 0;
      for (let yy = y0; yy < y1; yy++) {
        const wy = Math.min(yy + 1, sy1) - Math.max(yy, sy0);
        if (wy <= 0) continue;
        for (let xx = x0; xx < x1; xx++) {
          const wx = Math.min(xx + 1, sx1) - Math.max(xx, sx0);
          if (wx <= 0) continue;
          const w = wx * wy;
          sum += source[yy * width + xx] * w;
          weight += w;
        }
      }
      out[y * targetW + x] = weight > 0 ? Math.round(sum / weight) : 0;
    }
  }
  return out;
}

function resizeGray(
  source: Uint8Array,
  width: number,
  height: number,
  targetW: number,
  targetH: number,
): Uint8Array {
  const out = new Uint8Array(targetW * targetH);
  for (let y = 0; y < targetH; y++) {
    const sy = (y + 0.5) * height / targetH - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(sy)));
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < targetW; x++) {
      const sx = (x + 0.5) * width / targetW - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(sx)));
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const top = source[y0 * width + x0] * (1 - fx) +
        source[y0 * width + x1] * fx;
      const bottom = source[y1 * width + x0] * (1 - fx) +
        source[y1 * width + x1] * fx;
      out[y * targetW + x] = (top * (1 - fy) + bottom * fy) | 0;
    }
  }
  return out;
}

/**
 * log(exp(a) + exp(b)) without underflow.  The CTC forward recursion adds
 * probabilities that can be far below 1e-308 over a long string; computing
 * exp() first turns that path into -Infinity even though the sum is finite.
 */
function logAddExp(a: number, b: number): number {
  if (a === -Infinity) return b;
  if (b === -Infinity) return a;
  const max = a > b ? a : b;
  const min = a > b ? b : a;
  return max + Math.log1p(Math.exp(min - max));
}

export type CtcProbs = { data: Float32Array; time: number; classes: number };

/**
 * CTC forward log-probability of `labels` (class indices, 0 = blank) under
 * `probs`.  Exported so the numeric-stability contract can be unit-tested
 * without loading an ONNX model.
 */
export function ctcLogProb(probs: CtcProbs, labels: number[]): number {
  if (!labels.length || labels.some((index) => index <= 0)) return -Infinity;
  const T = probs.time;
  const L = labels.length;
  if (T < L) return -Infinity;
  const S = 2 * L + 1;
  const ext = new Int32Array(S);
  for (let s = 0; s < S; s++) ext[s] = s % 2 === 0 ? 0 : labels[(s - 1) / 2];
  let alpha = new Float64Array(S).fill(-Infinity);
  const first = probs.data.subarray(0, probs.classes);
  alpha[0] = Math.log(Math.max(first[0], 1e-12));
  if (S > 1) alpha[1] = Math.log(Math.max(first[ext[1]], 1e-12));
  for (let t = 1; t < T; t++) {
    const row = probs.data.subarray(t * probs.classes, (t + 1) * probs.classes);
    const next = new Float64Array(S).fill(-Infinity);
    for (let s = 0; s < S; s++) {
      let best = alpha[s];
      if (s >= 1) best = logAddExp(best, alpha[s - 1]);
      if (s >= 2 && ext[s] !== 0 && ext[s] !== ext[s - 2]) {
        best = logAddExp(best, alpha[s - 2]);
      }
      next[s] = best + Math.log(Math.max(row[ext[s]], 1e-12));
    }
    alpha = next;
  }
  return logAddExp(alpha[S - 1], S > 1 ? alpha[S - 2] : -Infinity);
}

function softmaxRow(
  values: Float32Array,
  offset: number,
  count: number,
): number[] {
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    if (values[offset + i] > max) max = values[offset + i];
  }
  let sum = 0;
  for (let i = 0; i < count; i++) sum += Math.exp(values[offset + i] - max);
  return Array.from(
    { length: count },
    (_, i) => Math.exp(values[offset + i] - max) / sum,
  );
}

export type TextResult = {
  text: string;
  confidence: number;
  chars: Array<[string, number]>;
};

/**
 * ORT intra-op thread count for a recogniser session.
 *
 * `S3SI_ORT_THREADS=<n>` (positive integer) overrides everything; otherwise
 * the caller supplies a hardware-derived default.  Reading the env is
 * best-effort so a file-runner command without `--allow-env` still works.
 */
export function ortThreads(fallback: number): number {
  try {
    const raw = Deno.env.get("S3SI_ORT_THREADS")?.trim();
    if (raw) {
      const value = Number(raw);
      if (Number.isFinite(value) && value >= 1) return Math.floor(value);
    }
  } catch {
    // No env permission: keep the computed default.
  }
  return Math.max(1, Math.floor(fallback));
}

/** Default CTC threads: 2 on 8+ logical cores, 1 on small machines. */
function defaultCtcThreads(): number {
  const cores = navigator.hardwareConcurrency || 4;
  return Math.min(2, Math.max(1, Math.floor(cores / 4)));
}

export class CtcRecognizer {
  #session: ort.InferenceSession;
  #inputName: string;
  #chars: string[];
  #charToIndex = new Map<string, number>();

  private constructor(
    session: ort.InferenceSession,
    inputName: string,
    chars: string[],
  ) {
    this.#session = session;
    this.#inputName = inputName;
    this.#chars = chars;
    chars.forEach((char, index) => {
      if (!this.#charToIndex.has(char)) this.#charToIndex.set(char, index);
    });
  }

  static async create(
    modelPath: string,
    dictPath: string,
  ): Promise<CtcRecognizer> {
    // The offline reference pins each CTC head to one intra-op thread; these
    // heads are small and letting every inference fan out across all cores
    // starves the context model.  On a multi-core box two intra-op threads
    // measurably cut PP-OCRv5 latency (death/feed reads) without starving the
    // frame loop; small machines stay at 1.  `S3SI_ORT_THREADS` overrides.
    const session = await ort.InferenceSession.create(modelPath, {
      intraOpNumThreads: ortThreads(defaultCtcThreads()),
      interOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    const dict = (await Deno.readTextFile(dictPath)).split(/\r?\n/);
    const chars = ["blank", ...dict, " "];
    return new CtcRecognizer(session, session.inputNames[0], chars);
  }

  async probabilities(
    crop: Crop,
    opts: { invert?: boolean; pad?: number; maxWidth?: number } = {},
  ): Promise<{ data: Float32Array; time: number; classes: number } | null> {
    let gray = crop.gray();
    if (opts.invert) gray = gray.map((value) => 255 - value);
    let width = crop.width;
    let height = crop.height;
    if (opts.pad) {
      const pad = opts.pad;
      const padded = new Uint8Array((width + pad * 2) * (height + pad * 2));
      for (let y = 0; y < height; y++) {
        padded.set(
          gray.subarray(y * width, (y + 1) * width),
          (y + pad) * (width + pad * 2) + pad,
        );
      }
      gray = padded;
      width += pad * 2;
      height += pad * 2;
    }
    if (height < 2 || width < 2) return null;
    const targetW = Math.min(
      opts.maxWidth ?? 1600,
      Math.max(1, Math.round(48 * width / height)),
    );
    const line = resizeGray(gray, width, height, targetW, 48);
    const input = new Float32Array(3 * 48 * targetW);
    const plane = 48 * targetW;
    for (let i = 0, p = 0; i < line.length; i++, p++) {
      const value = (line[i] / 255 - 0.5) / 0.5;
      input[p] = value;
      input[p + plane] = value;
      input[p + plane * 2] = value;
    }
    const tensor = new ort.Tensor("float32", input, [1, 3, 48, targetW]);
    const output = await this.#session.run({ [this.#inputName]: tensor });
    const data = output[this.#session.outputNames[0]].data as Float32Array;
    const dims = output[this.#session.outputNames[0]].dims;
    return { data, time: dims[1], classes: dims[2] };
  }

  decode(
    probs: { data: Float32Array; time: number; classes: number },
  ): TextResult {
    const chars: Array<[string, number]> = [];
    let previous = -1;
    for (let t = 0; t < probs.time; t++) {
      const row = probs.data.subarray(
        t * probs.classes,
        (t + 1) * probs.classes,
      );
      let best = 0;
      let confidence = row[0];
      for (let c = 1; c < row.length; c++) {
        if (row[c] > confidence) {
          confidence = row[c];
          best = c;
        }
      }
      if (best !== 0 && best !== previous) {
        chars.push([this.#chars[best] ?? "?", confidence]);
      }
      previous = best;
    }
    const text = chars.map(([char]) => char).join("");
    const confidence = chars.length
      ? chars.reduce((sum, [, c]) => sum + c, 0) / chars.length
      : 0;
    return { text, confidence, chars };
  }

  async recognize(
    crop: Crop,
    opts: { invert?: boolean; pad?: number; maxWidth?: number } = {},
  ): Promise<TextResult> {
    const decoded = await this.recognizeWithProbs(crop, opts);
    return decoded.result;
  }

  async recognizeWithProbs(
    crop: Crop,
    opts: { invert?: boolean; pad?: number; maxWidth?: number } = {},
  ): Promise<{
    result: TextResult;
    probs: { data: Float32Array; time: number; classes: number } | null;
  }> {
    const probs = await this.probabilities(crop, opts);
    return {
      result: probs
        ? this.decode(probs)
        : { text: "", confidence: 0, chars: [] },
      probs,
    };
  }

  ctcLogProb(
    probs: { data: Float32Array; time: number; classes: number },
    text: string,
  ): number {
    const labels = [...text].map((char) => this.#charToIndex.get(char) ?? 0);
    return ctcLogProb(probs, labels);
  }

  scoreTextsFromProbs(
    probs: { data: Float32Array; time: number; classes: number },
    candidates: string[],
  ): Array<[string, number]> {
    return candidates
      .map((candidate) =>
        [candidate, this.ctcLogProb(probs, candidate)] as [string, number]
      )
      .sort((a, b) => b[1] - a[1]);
  }

  async scoreTexts(
    crop: Crop,
    candidates: string[],
    opts: { pad?: number } = {},
  ): Promise<Array<[string, number]>> {
    const probs = await this.probabilities(crop, { pad: opts.pad ?? 3 });
    if (!probs) return [];
    return this.scoreTextsFromProbs(probs, candidates);
  }
}

function connectedComponents(
  mask: Uint8Array,
  width: number,
  height: number,
): Array<{ x: number; y: number; w: number; h: number; area: number }> {
  const seen = new Uint8Array(width * height);
  const out: Array<
    { x: number; y: number; w: number; h: number; area: number }
  > = [];
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    seen[start] = 1;
    stack.push(start);
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    let area = 0;
    while (stack.length) {
      const index = stack.pop()!;
      const x = index % width;
      const y = (index - x) / width;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (mask[next] && !seen[next]) {
            seen[next] = 1;
            stack.push(next);
          }
        }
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
  return out;
}

export class DigitReader {
  #session: ort.InferenceSession;
  #inputName: string;

  private constructor(session: ort.InferenceSession, inputName: string) {
    this.#session = session;
    this.#inputName = inputName;
  }

  static async create(modelPath: string): Promise<DigitReader> {
    const session = await ort.InferenceSession.create(modelPath, {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      graphOptimizationLevel: "all",
    });
    return new DigitReader(session, session.inputNames[0]);
  }

  segment(
    crop: Crop,
    minH = 28,
    maxH = 44,
    minW = 8,
    maxW = 24,
  ): Array<{ x: number; y: number; w: number; h: number }> {
    const mask = new Uint8Array(crop.width * crop.height);
    for (let i = 0, p = 0; i < crop.data.length; i += 3, p++) {
      const b = crop.data[i];
      const g = crop.data[i + 1];
      const r = crop.data[i + 2];
      mask[p] = b >= 165 && g >= 165 && r >= 165 ? 1 : 0;
    }
    return this.#segmentMask(
      mask,
      crop.width,
      crop.height,
      minH,
      maxH,
      minW,
      maxW,
    );
  }

  segmentGray(
    gray: Uint8Array,
    width: number,
    height: number,
    minH = 28,
    maxH = 44,
    minW = 8,
    maxW = 24,
  ): Array<{ x: number; y: number; w: number; h: number }> {
    const mask = new Uint8Array(gray.length);
    for (let i = 0; i < gray.length; i++) mask[i] = gray[i] >= 190 ? 1 : 0;
    return this.#segmentMask(mask, width, height, minH, maxH, minW, maxW);
  }

  #segmentMask(
    mask: Uint8Array,
    width: number,
    height: number,
    minH: number,
    maxH: number,
    minW: number,
    maxW: number,
  ): Array<{ x: number; y: number; w: number; h: number }> {
    return connectedComponents(mask, width, height)
      .filter((c) =>
        c.h >= minH && c.h <= maxH && c.w >= minW && c.w <= maxW &&
        c.area >= Math.max(70, 0.18 * c.w * c.h)
      )
      .map(({ x, y, w, h }) => ({ x, y, w, h }))
      .sort((a, b) => a.x - b.x);
  }

  #prep(
    gray: Uint8Array,
    width: number,
    comp: { x: number; y: number; w: number; h: number },
  ): Float32Array {
    return this.#prepFor(gray, width, comp.x, comp.y, comp.w, comp.h);
  }

  #prepFor(
    gray: Uint8Array,
    width: number,
    x: number,
    y: number,
    w: number,
    h: number,
  ): Float32Array {
    const side = Math.max(w, h) + 6;
    const canvas = new Uint8Array(side * side);
    const ox = (side - w) >> 1;
    const oy = (side - h) >> 1;
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        canvas[(oy + yy) * side + ox + xx] = gray[(y + yy) * width + x + xx];
      }
    }
    const resized = resizeAreaGray(canvas, side, side, 32, 32);
    const out = new Float32Array(resized.length);
    for (let i = 0; i < resized.length; i++) out[i] = resized[i] / 255;
    return out;
  }

  read(
    crop: Crop,
    count?: number,
  ): Promise<{ text: string; confidence: number } | null> {
    const comps = this.segment(crop);
    return this.#run(crop.gray(), crop.width, comps, count);
  }

  readGray(
    gray: Uint8Array,
    width: number,
    height: number,
    count?: number,
  ): Promise<{ text: string; confidence: number } | null> {
    const comps = this.segmentGray(gray, width, height);
    return this.#run(gray, width, comps, count);
  }

  async #run(
    gray: Uint8Array,
    width: number,
    comps: Array<{ x: number; y: number; w: number; h: number }>,
    count?: number,
  ): Promise<{ text: string; confidence: number } | null> {
    if (
      count !== undefined
        ? comps.length !== count
        : comps.length < 1 || comps.length > 3
    ) return null;
    const batch = new Float32Array(comps.length * 32 * 32);
    comps.forEach((comp, index) => {
      batch.set(this.#prep(gray, width, comp), index * 32 * 32);
    });
    const tensor = new ort.Tensor("float32", batch, [comps.length, 1, 32, 32]);
    const output = await this.#session.run({ [this.#inputName]: tensor });
    const logits = output[this.#session.outputNames[0]].data as Float32Array;
    let text = "";
    let minConfidence = 1;
    for (let i = 0; i < comps.length; i++) {
      const probs = softmaxRow(logits, i * 10, 10);
      let best = 0;
      for (let c = 1; c < 10; c++) if (probs[c] > probs[best]) best = c;
      text += String(best);
      minConfidence = Math.min(minConfidence, probs[best]);
    }
    return { text, confidence: minConfidence };
  }
}

/** Large centre-screen text lines, the death-banner trigger. */
export function deathLines(crop: Crop): Box[] {
  return findTextLines(crop, { threshold: 205, minHeight: 20, maxLines: 4 })
    .filter((line) => line.y2 - line.y1 >= 24 && line.x2 - line.x1 >= 80);
}

export function hasDeathText(crop: Crop): boolean {
  return deathLines(crop).length > 0;
}

/**
 * Cheap kill-feed pre-check: is there any bright horizontal text band inside
 * the feed's text column?  Bright gameplay ink and HUD splashes sit left of
 * the text column (icons) or are too short to be a row, so this rejects most
 * frames in a couple of milliseconds and lets the caller skip PP-OCRv5.
 */
export function hasKillfeedCandidate(crop: Crop): boolean {
  const tx1 = KILLFEED_TEXT.x1 - KILLFEED.x1;
  const tx2 = KILLFEED_TEXT.x2 - KILLFEED.x1;
  for (
    const line of findTextLines(crop, {
      threshold: 200,
      minHeight: 18,
      maxLines: 5,
    })
  ) {
    const x1 = Math.max(line.x1, tx1);
    const x2 = Math.min(line.x2, tx2);
    if (x2 - x1 >= 40) return true;
  }
  return false;
}

/**
 * Gate for one feed OCR pass.
 *
 * A visual card is the normal path.  The legacy bright-text band stays as a
 * fallback because the Japanese personal death row (`やられた!`) has no dark
 * capsule for `feed_cards.ts` to find; dropping that frame would lose the
 * only death evidence outside the DEATH box.
 */
export function hasFeedCandidate(
  crop: Crop,
  cards: readonly FeedCard[],
): boolean {
  return cards.length > 0 || hasKillfeedCandidate(crop);
}

/** Grammar-constrained respawn strings, `00`..`30` seconds. */
export const RESPAWN_CANDIDATES = Array.from(
  { length: 31 },
  (_, value) => `离复活还剩${String(value).padStart(2, "0")}秒`,
);
export const RESPAWN_CANDIDATES_JA = Array.from(
  { length: 31 },
  (_, value) => `復活まであと${String(value).padStart(2, "0")}秒`,
);

/**
 * Left edge of one kill-feed text row.
 *
 * `KILLFEED_TEXT.x1` (855 px) is the Chinese verb's measured left edge.  The
 * localized kill card starts further left: the English `Splatted` line begins
 * at x≈816 in the real recordings, so the old 855 column clipped `Sp`.  Keep
 * Chinese at 855 and start ja/en at 800 (16 px safety margin before the
 * measured 816).  The tight line box must not move this right again.
 */
export function killfeedTextStart(lang: UiLang): number {
  if (lang === "zh-Hans" || lang === "zh-Hant") {
    return KILLFEED_TEXT.x1 - KILLFEED.x1;
  }
  return KILLFEED_TEXT_LOCALIZED_X1;
}

export type TimerReading = {
  seconds: number | null;
  text: string;
  confidence: number;
  rejected: boolean;
};
export type RespawnReading = {
  seconds: number | null;
  text: string;
  confidence: number;
  rejected: boolean;
};
export type DeathReading = {
  kind: string | null;
  value: string | null;
  text: string;
  confidence: number;
  rejected: boolean;
};
export type KillFeedRow = {
  text: string;
  marker: string | null;
  victim: string | null;
  /** Canonical raw name before any roster matching, used for row identity. */
  rawVictim: string | null;
  rawZh?: string;
  rawJa?: string;
  confidence: number;
  box: Box;
  /**
   * Visual card that produced this row: capsule bounds, icon block and the
   * dynamic text ROI.  Present when the detector found the card, so the
   * tracker can key the row by the physical card instead of OCR spelling.
   */
  card?: FeedCard;
};

const DIGIT_MAP: Record<string, string> = {
  "O": "0",
  "o": "0",
  "０": "0",
  "１": "1",
  "２": "2",
  "３": "3",
  "４": "4",
  "５": "5",
  "６": "6",
  "７": "7",
  "８": "8",
  "９": "9",
  "I": "1",
  "l": "1",
  "|": "1",
  "!": "1",
  "S": "5",
  "B": "8",
  "Z": "2",
  "G": "6",
  "g": "9",
  "q": "9",
  "D": "0",
  "：": ":",
  "﹕": ":",
  "·": ":",
  "•": ":",
};

export function normalizeDigits(text: string): string {
  return [...text.normalize("NFKC")].map((char) => DIGIT_MAP[char] ?? char)
    .join("");
}

export function parseTimer(text: string, confidence: number): TimerReading {
  const compact = normalizeDigits(text).replace(/\s+/g, "");
  let match = compact.match(/^([0-5])\s*[:.]?\s*([0-5][0-9])$/);
  if (match) {
    return {
      seconds: Number(match[1]) * 60 + Number(match[2]),
      text,
      confidence,
      rejected: false,
    };
  }
  const digits = compact.replace(/\D/g, "");
  if (digits.length === 3) {
    match = digits.match(/^([0-5])([0-5][0-9])$/);
    if (match) {
      return {
        seconds: Number(match[1]) * 60 + Number(match[2]),
        text,
        confidence,
        rejected: false,
      };
    }
  }
  // A two-digit fragment is not a battle timer.  Treating "59" as 5:09 would
  // turn a clipped OCR read into a false 309 s clock; the stride will re-read.
  return { seconds: null, text, confidence, rejected: true };
}

export function parseRespawn(text: string, confidence: number): RespawnReading {
  // Match English before `normalizeDigits`, since `DIGIT_MAP` maps `g` -> `9`.
  const enMatch = text.normalize("NFKC").match(
    /respawn(?:ing)?\s*in\s*([0-9OoIl|!SBZGqD]{1,2})\b/i,
  );
  if (enMatch) {
    const digits = normalizeDigits(enMatch[1]);
    if (/^\d{1,2}$/.test(digits)) {
      const seconds = Number(digits);
      if (seconds <= 30) {
        return { seconds, text, confidence, rejected: false };
      }
    }
  }
  const compact = normalizeDigits(text).replace(/\s+/g, "");
  if (!compact.includes("秒")) {
    return { seconds: null, text, confidence, rejected: true };
  }
  // Simplified/Traditional Chinese (`离复活还剩03秒` / `距離復活還剩03秒`) and
  // Japanese (`復活まであと03秒`, tolerating OCR dropping `で` or reading `て`).
  const match = compact.match(
    /(?:复活|復活).*?(?:剩|あと|まで|まて).*?(\d{1,2})\s*秒|(?:剩|まであと)\s*(\d{1,2})\s*秒/,
  );
  if (!match) return { seconds: null, text, confidence, rejected: true };
  const seconds = Number(match[1] ?? match[2]);
  if (seconds > 30) return { seconds: null, text, confidence, rejected: true };
  return { seconds, text, confidence, rejected: false };
}

function cleanVictim(value: string | null | undefined): string | null {
  if (!value) return null;
  const tail = value
    .normalize("NFKC")
    .trim()
    .replace(/^[\s!！?？,，、.。:：;；]+/u, "")
    .replace(/[\s!！?？,，、.。:：;；]+$/u, "")
    .trim();
  return tail || null;
}

/**
 * Kill-feed grammar for the localized UIs.
 *
 * Japanese: `<name> を たおした!`, death `<name> に やられた!` (no name for an
 * unattributed death).  English: `Splatted <name>!`, death
 * `Splatted by <name>!`.  OCR can drop the leading `た` (`おした`) or the
 * leading `S` (`platted`), so both spellings are accepted.
 */
function victimFromJapanese(text: string): string | null {
  const compact = text.normalize("NFKC").replace(/\s+/g, "").trim();
  let match = compact.match(/(.+?)にやられた/);
  if (match) return cleanVictim(match[1]);
  match = compact.match(/(.+?)を(?:た?おした|倒した|撃った)/);
  if (match) return cleanVictim(match[1]);
  // The particle itself can be lost: `さうおした!`.
  match = compact.match(/(.+?)(?:たおした|おした|倒した|撃った)[!！?？。]*$/);
  if (match) return cleanVictim(match[1]);
  return null;
}

function victimFromEnglish(text: string): string | null {
  const spaced = text.normalize("NFKC").replace(/\s+/g, " ").trim();
  let match = spaced.match(/platted\s*by\s*(.*?)\s*[!！?？]*$/i);
  if (match) return cleanVictim(match[1]);
  match = spaced.match(/platted\s*(.+?)\s*[!！?？]*$/i);
  if (match) return cleanVictim(match[1]);
  return null;
}

/**
 * Is this death row the player's own death rather than a teammate's?
 *
 * Japanese team feeds put a subject before the killer (`<mate> が <killer> に
 * やられた`); a personal death has no `が` before `に やられた`.  English
 * personal deaths start with `Splatted by`; a teammate row starts with the
 * teammate name.
 */
export function isPersonalDeath(text: string, lang: UiLang): boolean {
  const normalized = text.normalize("NFKC").trim();
  if (lang === "en") {
    return /^[\s\p{P}\p{S}]*s?platted\s*by/iu.test(normalized);
  }
  if (lang === "ja") {
    const compact = normalized.replace(/\s+/g, "");
    if (/^やられた|^やられました/.test(compact)) return true;
    const index = compact.search(/にやられた/);
    if (index <= 0) return false;
    const subject = compact.slice(0, index);
    return !subject.includes("が");
  }
  return false;
}

/**
 * A feed row that can carry a live kill/assist event.
 *
 * Personal deaths in Splatoon 3 are drawn in the centre `DEATH` box and the
 * bottom-right `RESPAWN` countdown across every language (zh-Hans, zh-Hant,
 * ja, en).  A bare `やられた!` seen inside the bottom `KILLFEED` crop is a
 * teammate's 3D world-space "Ouch!" callout drifting through the lower camera
 * view and must never open a death episode.
 */
export function isCountedFeedRow(
  rowMarker: string | null | undefined,
  _text: string,
  _lang: UiLang,
): boolean {
  return rowMarker === "kill" || rowMarker === "assist";
}

/**
 * First readable feed/death row decides the UI language when `--ui-lang auto`
 * is selected.  Patterns are deliberately verb-only: player names are
 * arbitrary and must not vote.
 */
export function detectUiLang(text: string): UiLang | null {
  const normalized = text.normalize("NFKC");
  if (/platted/i.test(normalized)) return "en";
  if (/やられた|たおした|をおした|倒した|アシスト/.test(normalized)) {
    return "ja";
  }
  if (/擊倒|陣亡|助攻|協助|被擊/.test(normalized)) return "zh-Hant";
  if (/击倒|阵亡|助攻|协助|被击/.test(normalized)) return "zh-Hans";
  return null;
}

/** Mutable language state owned by one OCR instance. */
export class UiLanguageTracker {
  #option: UiLangOption;
  #language: UiLang | null;

  constructor(option: UiLangOption = "zh-Hans") {
    this.#option = option;
    this.#language = option === "auto" ? null : option;
  }

  get mode(): UiLangOption {
    return this.#option;
  }

  /** `null` until auto detection sees a readable row. */
  get detected(): UiLang | null {
    return this.#language;
  }

  /** Language to parse with; unknown auto falls back to the old zh-Hans path. */
  get resolved(): UiLang {
    return this.#language ?? "zh-Hans";
  }

  observe(text: string): UiLang {
    if (this.#option === "auto" && this.#language === null) {
      const found = detectUiLang(text);
      if (found) this.#language = found;
    }
    return this.resolved;
  }
}

export function parseDeath(
  lines: string[],
  confidence: number,
  lang: UiLang = "zh-Hans",
): DeathReading {
  const text = lines.map((line) => line.trim()).filter(Boolean).join("");
  if (lang === "ja") return parseDeathJapanese(lines, confidence);
  if (lang === "en") return parseDeathEnglish(lines, confidence);
  const compact = text.normalize("NFKC").replace(/\s+/g, "");
  let match = compact.match(/因(.+?)而[阵陣]亡/);
  if (match) {
    return {
      kind: "cause",
      value: match[1],
      text,
      confidence,
      rejected: false,
    };
  }
  match = compact.match(/被(.+?)(?:击倒|阵亡|打飞|擊倒|陣亡|打飛)/);
  if (match) {
    return {
      kind: "player",
      value: match[1],
      text,
      confidence,
      rejected: false,
    };
  }
  match = compact.match(/(.+?)(?:击倒了你|把你击倒|擊倒了你|把你擊倒)/);
  if (match) {
    return {
      kind: "player",
      value: match[1],
      text,
      confidence,
      rejected: false,
    };
  }
  if (!compact) {
    return { kind: null, value: null, text, confidence, rejected: true };
  }
  return { kind: "unknown", value: compact, text, confidence, rejected: false };
}

function parseDeathJapanese(
  lines: string[],
  confidence: number,
): DeathReading {
  const text = lines.map((line) => line.trim()).filter(Boolean).join(" ");
  const compact = text.normalize("NFKC").replace(/\s+/g, "");
  if (!compact) {
    return { kind: null, value: null, text, confidence, rejected: true };
  }
  // Splatoon 3 Japanese death cards draw `<weapon> で` above `やられた!`
  // (or `<name> に やられた!` in classic phrasing).  OCR occasionally drops
  // the `で` particle (`ホットブラスターカスタム やられた!`) or misreads it
  // as `て`, while a teammate's 3D world-space "Ouch!" callout drifting
  // across the centre of the screen reads bare `やられた!` (or 1-char noise
  // like `上 やられた!` / `× やられた!`).  Require a real cause/weapon prefix
  // before the verb so teammate callouts never fabricate deaths.
  const particleMatch = compact.match(/(.+?)[にで]やられた/);
  if (particleMatch) {
    const cause = cleanVictim(particleMatch[1]);
    if (cause && [...cause].length >= 2) {
      return {
        kind: "player",
        value: cause,
        text,
        confidence,
        rejected: false,
      };
    }
  }
  const verbMatch = compact.match(/(.+?)(?:やられた|やられました|倒された)/);
  if (verbMatch) {
    const prefix = cleanVictim(verbMatch[1]);
    if (prefix && [...prefix].length >= 2) {
      return {
        kind: "player",
        value: null,
        text,
        confidence,
        rejected: false,
      };
    }
  }
  return { kind: "unknown", value: compact, text, confidence, rejected: false };
}

function parseDeathEnglish(lines: string[], confidence: number): DeathReading {
  const text = lines.map((line) => line.trim()).filter(Boolean).join(" ");
  const spaced = text.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!spaced) {
    return { kind: null, value: null, text, confidence, rejected: true };
  }
  // The game draws `Splatted by <weapon>!`; PP-OCRv5 often drops the spaces
  // (`Splattedbythe Rainmaker!`), so accept zero whitespace around `by`.
  // A line that is only `Splatted by` / `Splattedby` is still a personal death
  // and must not wait for the wrapped weapon line.
  const match = spaced.match(/platted\s*by\s*(.*)$/i);
  if (match) {
    return {
      kind: "player",
      value: cleanVictim(match[1]),
      text,
      confidence,
      rejected: false,
    };
  }
  return { kind: "unknown", value: spaced, text, confidence, rejected: false };
}

const KILL_PREFIXES = [
  "击倒了",
  "击倒",
  "打倒了",
  "倒了",
  // Defensive aliases for a clipped leading 击 (fixed geometrically by the
  // feed-card ROI, but cheap insurance for degraded captures).
  "到了",
  "击了",
  "擊倒了",
  "擊倒",
];
const ASSIST_MARKERS = ["助攻", "协助", "協助"];
const DEATH_MARKERS = [
  "阵亡",
  "被击倒",
  "被击败",
  "被击飞",
  "陣亡",
  "被擊倒",
  "被擊敗",
  "被擊飛",
];

function compactName(value: string): string {
  return normalizeName(value);
}

function nameScore(text: string, name: string): number {
  const chars = [...text];
  const target = [...name];
  let best = 0;
  const min = Math.max(1, target.length - 2);
  const max = target.length + 3;
  for (let start = 0; start < chars.length; start++) {
    for (
      let length = min;
      length <= max && start + length <= chars.length;
      length++
    ) {
      const window = chars.slice(start, start + length).join("");
      const distance = editDistance(window, name);
      const score = 1 - distance / Math.max(length, target.length);
      if (score > best) best = score;
    }
  }
  return best;
}

/**
 * Kill-feed victim from the decoded row.  A known roster gets a fuzzy match on
 * the decoded text; this is far safer than CTC scoring, which can map a noisy
 * row to an unrelated teammate (m1129 at 109.1 s: "圭倒了Cardinal!" scored as
 * "Space").  Without a roster, strip the Chinese verb glyphs and trailing
 * punctuation so the same row keeps one identity.
 */
export function victimFromText(
  text: string,
  roster: string[] | null,
  lang: UiLang = "zh-Hans",
): string | null {
  if (!text.trim()) return null;
  if (lang === "ja") {
    const tail = victimFromJapanese(text);
    return rosterMatch(tail, roster);
  }
  if (lang === "en") {
    const tail = victimFromEnglish(text);
    return rosterMatch(tail, roster);
  }
  // The verb may itself be partly garbled; 了 is the particle that follows
  // 击倒/助攻, so it is a safe second boundary for the name.
  const marker = text.search(/[倒助了]/);
  let tail = marker >= 0 ? text.slice(marker + 1) : text;
  tail = tail
    .replace(/^[了7!！\p{P}\p{S}\d]+/u, "")
    .replace(/[\p{P}\p{S}]+$/u, "")
    .trim();
  return rosterMatch(tail || null, roster);
}

function rosterMatch(
  tail: string | null,
  roster: string[] | null,
): string | null {
  if (!tail) return null;
  if (roster && roster.length) {
    const compact = compactName(tail);
    const ranked = roster
      .map((name) => ({ name, score: nameScore(compact, compactName(name)) }))
      .sort((a, b) => b.score - a.score);
    const best = ranked[0];
    const second = ranked[1];
    if (
      best &&
      best.score >= 0.62 &&
      (!second || best.score - second.score >= 0.04)
    ) {
      return best.name;
    }
  }
  return tail;
}

export function marker(text: string, lang: UiLang = "zh-Hans"): string | null {
  if (lang === "ja") {
    if (/アシスト|手助け/.test(text)) return "assist";
    if (/やられた|やられました|倒された|撃たれた/.test(text)) return "death";
    if (/たおした|たおす|倒した|撃った/.test(text)) return "kill";
    if (/[をゐ]\s*た?おした/.test(text)) return "kill";
    return null;
  }
  if (lang === "en") {
    if (/\bassist(?:ed)?\b/i.test(text)) return "assist";
    if (/platted\s*by/i.test(text)) return "death";
    if (/platted/i.test(text)) return "kill";
    return null;
  }
  if (ASSIST_MARKERS.some((value) => text.includes(value))) return "assist";
  if (
    DEATH_MARKERS.some((value) => text.includes(value)) ||
    /被.{0,12}(击倒|击败|击飞|打飞|擊倒|擊敗|擊飛|打飛)/.test(text)
  ) {
    return "death";
  }
  if (KILL_PREFIXES.some((value) => text.includes(value))) return "kill";
  return null;
}

/**
 * Padding for the PP-OCRv5 recogniser, in source pixels per side.
 *
 * Measured on the consolidated single-head model: the death banner and
 * kill-feed rows are ~37-45 px tall and need 1 px (3 px dropped death lines to
 * 47.6%); the respawn countdown lines sit at 46-55 px and need 2 px; the large
 * judgement splash text is 56 px or taller and needs 3 px.
 */
export function adaptivePad(height: number): number {
  return height < 45 ? 1 : height <= 55 ? 2 : 3;
}

export class SplatoonOCR {
  #rec: CtcRecognizer;
  #digits: DigitReader;
  #lang: UiLanguageTracker;

  private constructor(
    rec: CtcRecognizer,
    digits: DigitReader,
    uiLang: UiLangOption,
  ) {
    this.#rec = rec;
    this.#digits = digits;
    this.#lang = new UiLanguageTracker(uiLang);
  }

  static async create(
    modelDir: string,
    opts: { uiLang?: UiLangOption } = {},
  ): Promise<SplatoonOCR> {
    const rec = await CtcRecognizer.create(
      `${modelDir}/ch_PP-OCRv5_rec_mobile_infer.onnx`,
      `${modelDir}/ppocrv5_dict.txt`,
    );
    const digits = await DigitReader.create(`${modelDir}/timer_digits.onnx`);
    return new SplatoonOCR(rec, digits, opts.uiLang ?? "zh-Hans");
  }

  /** Resolved UI language (auto mode falls back to zh-Hans until detected). */
  get uiLang(): UiLang {
    return this.#lang.resolved;
  }

  /** `null` until auto detection has seen a readable row. */
  get detectedUiLang(): UiLang | null {
    return this.#lang.detected;
  }

  /**
   * Recognize one tight text line with the shared PP-OCRv5 head.
   *
   * The ranked objective digits are larger than the timer plate and the tiny
   * digit classifier confuses 99 with 88 at that size, so the objective reader
   * uses this line recognizer (~3-8 ms on a ~90x50 crop).
   */
  recognizeLine(
    crop: Crop,
    opts: { pad?: number } = {},
  ): Promise<{ text: string; confidence: number }> {
    return this.#rec.recognize(crop, { pad: opts.pad ?? 2 });
  }

  timer(
    frame: Uint8Array,
    width: number,
    height: number,
  ): Promise<TimerReading> {
    return this.timerCrop(Crop.fromFrame(frame, width, height, TIMER));
  }

  async timerCrop(crop: Crop): Promise<TimerReading> {
    const lines = findTextLines(crop, { minHeight: 18, maxLines: 3 }).sort((
      a,
      b,
    ) => (b.x2 - b.x1) * (b.y2 - b.y1) - (a.x2 - a.x1) * (a.y2 - a.y1));
    if (!lines.length) {
      return { seconds: null, text: "", confidence: 0, rejected: true };
    }
    // Fast path: the game-font digit classifier on the candidate lines.  It is
    // far cheaper and far more accurate than PP-OCRv5 on this plate.
    for (const line of lines.slice(0, 3)) {
      const lineCrop = crop.sub(line.x1, line.y1, line.x2, line.y2);
      const digits = await this.#digits.readGray(
        lineCrop.gray(),
        lineCrop.width,
        lineCrop.height,
        3,
      );
      if (!digits) continue;
      const minutes = Number(digits.text[0]);
      const seconds = Number(digits.text.slice(1));
      if (
        minutes >= 0 && minutes <= 5 && seconds >= 0 && seconds < 60 &&
        digits.confidence >= 0.75
      ) {
        return {
          seconds: minutes * 60 + seconds,
          text: digits.text,
          confidence: digits.confidence,
          rejected: false,
        };
      }
    }
    // Slow fallback: one PP-OCRv5 read of the largest candidate line only.
    // At 2 Hz a three-line sweep costs ~100 ms per bright-HUD frame and buys
    // almost nothing over the widest line.
    const largest = lines[0];
    const lineCrop = crop.sub(largest.x1, largest.y1, largest.x2, largest.y2);
    const result = await this.#rec.recognize(lineCrop, {
      pad: adaptivePad(lineCrop.height),
    });
    return parseTimer(result.text, result.confidence);
  }

  respawn(
    frame: Uint8Array,
    width: number,
    height: number,
  ): Promise<RespawnReading> {
    return this.respawnCrop(Crop.fromFrame(frame, width, height, RESPAWN));
  }

  async respawnCrop(crop: Crop): Promise<RespawnReading> {
    const lines = findTextLines(crop, { minHeight: 14, maxLines: 2 });
    let best: RespawnReading | null = null;
    for (const line of lines) {
      const lineCrop = crop.sub(line.x1, line.y1, line.x2, line.y2);
      const decoded = await this.#rec.recognizeWithProbs(lineCrop, {
        pad: adaptivePad(lineCrop.height),
      });
      const rec = decoded.result;
      const direct = parseRespawn(rec.text, rec.confidence);
      if (!best || rec.confidence > best.confidence) best = direct;
      const normalized = normalizeDigits(rec.text).replace(/\s+/g, "");
      if (normalized.includes("秒") && decoded.probs) {
        const candidates = normalized.includes("复活")
          ? RESPAWN_CANDIDATES
          : normalized.includes("復活") &&
              (normalized.includes("あと") || normalized.includes("ま"))
          ? RESPAWN_CANDIDATES_JA
          : null;
        if (candidates) {
          // The countdown phrase is present, so run the grammar-constrained CTC
          // decoder: the open-vocabulary head can read the digit as a letter
          // even when it sees the rest of the phrase.  Reuse the probabilities
          // from the read above instead of running the same crop through ONNX
          // twice.
          const ranked = this.#rec.scoreTextsFromProbs(
            decoded.probs,
            candidates,
          );
          const top = ranked[0];
          const digits = top && Number.isFinite(top[1])
            ? top[0].match(/(\d{2})秒/)
            : null;
          if (top && digits) {
            return {
              seconds: Number(digits[1]),
              text: top[0],
              confidence: 0.95,
              rejected: false,
            };
          }
        }
      }
      if (!direct.rejected) return direct;
    }
    return best ?? { seconds: null, text: "", confidence: 0, rejected: true };
  }

  death(
    frame: Uint8Array,
    width: number,
    height: number,
  ): Promise<DeathReading> {
    return this.deathCrop(Crop.fromFrame(frame, width, height, DEATH));
  }

  async deathCrop(crop: Crop): Promise<DeathReading> {
    const lines = deathLines(crop);
    const texts: string[] = [];
    const confidences: number[] = [];
    for (const line of lines) {
      const result = await this.#rec.recognize(
        crop.sub(line.x1, line.y1, line.x2, line.y2),
        { pad: adaptivePad(line.y2 - line.y1) },
      );
      if (result.text.trim()) {
        texts.push(result.text.trim());
        confidences.push(result.confidence);
      }
      // The banner wraps one sentence across two or three lines ("因" / "墨水"
      // / "而阵亡"), so parse what is accumulated after every read and stop as
      // soon as it is a classifiable cause/player sentence.  Reading the
      // remaining 1-2 lines would double the p90 cost for no extra information.
      const confidence = confidences.length
        ? confidences.reduce((a, b) => a + b, 0) / confidences.length
        : 0;
      this.#lang.observe(texts.join(""));
      const reading = parseDeath(texts, confidence, this.#lang.resolved);
      if (reading.kind === "cause" || reading.kind === "player") return reading;
    }
    const confidence = confidences.length
      ? confidences.reduce((a, b) => a + b, 0) / confidences.length
      : 0;
    this.#lang.observe(texts.join(""));
    return parseDeath(texts, confidence, this.#lang.resolved);
  }

  killfeed(
    frame: Uint8Array,
    width: number,
    height: number,
    roster: string[] | null,
  ): Promise<KillFeedRow[]> {
    return this.killfeedCrop(
      Crop.fromFrame(frame, width, height, KILLFEED),
      roster,
    );
  }

  async killfeedCrop(
    crop: Crop,
    roster: string[] | null,
    all = false,
    cards?: readonly FeedCard[],
  ): Promise<KillFeedRow[]> {
    const detected = cards ?? detectFeedCards(crop);
    if (detected.length) {
      const cardRows = await this.#killfeedCards(crop, roster, detected);
      if (cardRows.length) {
        if (all) return cardRows;
        const marked = cardRows.filter((row) => row.marker);
        return marked.length ? marked : cardRows;
      }
    }
    return this.#killfeedLegacy(crop, roster, all);
  }

  /**
   * Read one visually detected card per row through its dynamic text ROI.
   *
   * The ROI starts at the icon's right edge, not at a fixed language column:
   * the capsule is centred, so a long victim name pushes the text left of the
   * old 855 column and a fixed crop silently cut the first glyph
   * (`击倒了Now or Never Seven!` -> `到了...`).
   */
  async #killfeedCards(
    crop: Crop,
    roster: string[] | null,
    cards: readonly FeedCard[],
  ): Promise<KillFeedRow[]> {
    const rows: KillFeedRow[] = [];
    for (const card of cards) {
      const y1 = Math.max(0, card.y1 + 2);
      const y2 = Math.min(crop.height, card.y2 - 2);
      let x1 = Math.max(0, card.textX1);
      const x2 = Math.min(crop.width, card.textX2);
      if (x2 - x1 < 40 || y2 - y1 < 16) continue;
      let line = crop.sub(x1, y1, x2, y2);
      let pad = adaptivePad(line.height);
      let decoded = await this.#rec.recognizeWithProbs(line, { pad });
      let text = decoded.result.text;
      // Detector found the capsule but the dynamic ROI read nothing: retry the
      // wider legacy column once, so an unusual font still gets a chance
      // instead of dropping the row.
      if (!text.trim()) {
        const retryX1 = Math.max(0, Math.min(x1, card.x1 + 96));
        if (retryX1 < x1) {
          const retryLine = crop.sub(retryX1, y1, x2, y2);
          const retry = await this.#rec.recognizeWithProbs(retryLine, {
            pad: adaptivePad(retryLine.height),
          });
          if (retry.result.text.trim()) {
            x1 = retryX1;
            line = retryLine;
            pad = adaptivePad(retryLine.height);
            decoded = retry;
            text = retry.result.text;
          }
        }
      }
      if (!text.trim()) continue;
      this.#lang.observe(text);
      const mark = marker(text, this.#lang.resolved);
      const rawVictim = victimFromText(text, null, this.#lang.resolved);
      let victim = rawVictim;
      if (roster && roster.length) {
        // Closed-set CTC over the row still owns the canonical spelling; the
        // dynamic ROI only improves what the recogniser sees.
        const matched = await this.matchRoster(
          line,
          roster,
          decoded.probs,
          pad,
        );
        if (matched) victim = matched;
      }
      rows.push({
        text: text.trim(),
        marker: mark,
        victim,
        rawVictim,
        rawZh: decoded.result.text,
        rawJa: decoded.result.text,
        confidence: decoded.result.confidence,
        box: { x1, y1, x2, y2 },
        card,
      });
    }
    return rows;
  }

  /**
   * Legacy text-line path, kept for callers that hand in a crop without the
   * feed-card layout (synthetic tests, pre-cropped probes, unusual scenes).
   * The live pipeline uses the visual card path above.
   */
  async #killfeedLegacy(
    crop: Crop,
    roster: string[] | null,
    all = false,
  ): Promise<KillFeedRow[]> {
    const rawLines = findTextLines(crop, {
      threshold: 200,
      minHeight: 18,
      maxLines: 5,
    });
    const tx2 = KILLFEED_TEXT.x2 - KILLFEED.x1;
    const rows: KillFeedRow[] = [];
    for (const box of rawLines) {
      const inner = crop.sub(box.x1, box.y1, box.x2, box.y2);
      const tightLines = findTextLines(inner, {
        threshold: 215,
        minHeight: 16,
        maxLines: 2,
      });
      const tight = tightLines.sort((a, b) =>
        (b.x2 - b.x1) * (b.y2 - b.y1) - (a.x2 - a.x1) * (a.y2 - a.y1)
      )[0] ?? { x1: 0, y1: 0, x2: inner.width, y2: inner.height };
      // Convert the tight box back to the KILLFEED crop, then clip its x range
      // to the text column; the icon block must not reach the recognizer.
      const absX1 = box.x1 + tight.x1;
      const absY1 = box.y1 + tight.y1;
      const absX2 = box.x1 + tight.x2;
      const absY2 = box.y1 + tight.y2;
      const lang = this.#lang.resolved;
      const localized = lang === "ja" || lang === "en";
      const textStart = killfeedTextStart(lang);
      // The tight line box can start at the old Chinese column (169) even when
      // the localized first glyph sits at 130.  For ja/en the measured 800 px
      // column wins; Chinese keeps `max(tight, 855)` unchanged.
      const left = localized ? textStart : Math.max(absX1, textStart);
      const x2 = Math.min(absX2, tx2);
      if (x2 - left < 40) {
        continue;
      }
      let x1 = left;
      let line = crop.sub(x1, absY1, x2, absY2);
      let pad = adaptivePad(line.height);
      let decoded = await this.#rec.recognizeWithProbs(line, { pad });
      let text = decoded.result.text;
      // The icon/bar outline can form a layout line with no text; it must not
      // become a roster-matched event.
      if (!text.trim()) {
        continue;
      }
      // `--ui-lang auto`: the first readable row may be exactly the one whose
      // first glyph was clipped by the old Chinese column.  Once that row
      // identifies the language, re-read it with the localized left edge.
      const before = this.#lang.resolved;
      const resolved = this.#lang.observe(text);
      if (resolved !== before) {
        const retryStart = killfeedTextStart(resolved);
        const retryX1 = resolved === "ja" || resolved === "en"
          ? retryStart
          : Math.max(absX1, retryStart);
        if (retryX1 < x1) {
          const retryLine = crop.sub(retryX1, absY1, x2, absY2);
          const retryPad = adaptivePad(retryLine.height);
          const retry = await this.#rec.recognizeWithProbs(retryLine, {
            pad: retryPad,
          });
          if (retry.result.text.trim()) {
            x1 = retryX1;
            line = retryLine;
            pad = retryPad;
            decoded = retry;
            text = retry.result.text;
          }
        }
      }
      const mark = marker(text, this.#lang.resolved);
      const rawVictim = victimFromText(text, null, this.#lang.resolved);
      let victim = rawVictim;
      if (roster && roster.length) {
        // Known roster: closed-set CTC over the whole row.  The name line is
        // too easy to mis-split when the verb glyphs are noisy, and a fuzzy
        // string match fails on the game's stylised Japanese font.
        const matched = await this.matchRoster(
          line,
          roster,
          decoded.probs,
          pad,
        );
        if (matched) {
          victim = matched;
        }
      }
      rows.push({
        text: text.trim(),
        marker: mark,
        victim,
        rawVictim,
        rawZh: decoded.result.text,
        rawJa: decoded.result.text,
        confidence: decoded.result.confidence,
        box: { x1, y1: absY1, x2, y2: absY2 },
      });
    }
    if (all) return rows;
    const marked = rows.filter((row) => row.marker);
    return marked.length ? marked : rows;
  }

  async matchRoster(
    crop: Crop,
    roster: string[],
    rawProbs?: CtcProbs | null,
    pad?: number,
  ): Promise<string | null> {
    const gray = crop.gray();
    const binary = new Uint8Array(gray.length);
    for (let i = 0; i < gray.length; i++) binary[i] = gray[i] >= 120 ? 255 : 0;
    const binaryCrop = Crop.fromGray(binary, crop.width, crop.height);
    // The caller already ran the raw crop through the recogniser; scoring
    // that probability matrix is free.  Only the binary variant needs a new
    // inference.
    const [raw, binaryProbs] = await Promise.all([
      rawProbs ?? this.#rec.probabilities(crop, { pad }),
      this.#rec.probabilities(binaryCrop, { pad }),
    ]);
    const variants = [raw, binaryProbs];
    const totals = new Map(roster.map((name) => [name, 0]));
    let seen = 0;
    for (const probs of variants) {
      if (!probs) continue;
      const ranked = this.#rec.scoreTextsFromProbs(probs, roster);
      if (!ranked.length || !Number.isFinite(ranked[0][1])) continue;
      seen++;
      const top = ranked[0][1];
      for (const [name, score] of ranked) {
        totals.set(
          name,
          (totals.get(name) ?? 0) +
            (Number.isFinite(score) ? score - top : -1e4),
        );
      }
    }
    if (!seen) return null;
    const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    return ranked[0]?.[0] ?? null;
  }
}
