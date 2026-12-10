/**
 * Minimal offline QR encoder (byte mode, EC level M, versions 1-10).
 *
 * The LAN companion QR must render with no network and no third-party CDN, so
 * the matrix is generated locally from the scan URL. Versions 1-10 hold up to
 * 213 bytes at level M, far more than `http://192.168.x.x:8765/companion?t=`
 * ever needs. The implementation follows ISO/IEC 18004: mode/count header,
 * Reed-Solomon blocks, zig-zag placement, all eight masks with the standard
 * penalty score, format BCH bits and version bits for v7+.
 */

export type QRMatrix = {
  version: number;
  size: number;
  /** Row-major; true means a dark module. */
  modules: boolean[][];
};

type BlockSpec = { ec: number; groups: Array<[count: number, dataCodewords: number]> };

/** EC level M block layout per version (ISO/IEC 18004 Table 9). */
const M_BLOCKS: Record<number, BlockSpec> = {
  1: { ec: 10, groups: [[1, 16]] },
  2: { ec: 16, groups: [[1, 28]] },
  3: { ec: 26, groups: [[1, 44]] },
  4: { ec: 18, groups: [[2, 32]] },
  5: { ec: 24, groups: [[2, 43]] },
  6: { ec: 16, groups: [[4, 27]] },
  7: { ec: 18, groups: [[4, 31]] },
  8: { ec: 22, groups: [[2, 38], [2, 39]] },
  9: { ec: 22, groups: [[3, 36], [2, 37]] },
  10: { ec: 26, groups: [[4, 43], [1, 44]] },
};

const ALIGNMENT: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const MAX_VERSION = 10;
/** Character count uses 8 bits below version 10, 16 from version 10. */
const COUNT_BITS_SMALL = 8;
const COUNT_BITS_LARGE = 16;

// ---------------------------------------------------------------- GF(256)
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let value = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = value;
    LOG[value] = i;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a]! + LOG[b]!]!;
}

function rsGenerator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, EXP[i]!);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: number[], degree: number): number[] {
  const gen = rsGenerator(degree);
  const remainder = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0]!;
    remainder.shift();
    remainder.push(0);
    for (let i = 0; i < degree; i++) {
      remainder[i]! ^= gfMul(gen[i + 1]!, factor);
    }
  }
  return remainder;
}

// ---------------------------------------------------------------- bits
class BitBuffer {
  readonly bits: number[] = [];

  push(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) {
      this.bits.push((value >>> i) & 1);
    }
  }

  get length(): number {
    return this.bits.length;
  }
}

function utf8Bytes(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

function specFor(version: number): BlockSpec {
  const spec = M_BLOCKS[version];
  if (!spec) throw new Error(`unsupported QR version ${version}`);
  return spec;
}

function dataCodewordCount(version: number): number {
  const spec = specFor(version);
  let total = 0;
  for (const [count, codewords] of spec.groups) total += count * codewords;
  return total;
}

function chooseVersion(byteLength: number): number {
  for (let version = 1; version <= MAX_VERSION; version++) {
    const countBits = version >= 10 ? COUNT_BITS_LARGE : COUNT_BITS_SMALL;
    const needed = 4 + countBits + byteLength * 8;
    if (needed <= dataCodewordCount(version) * 8) return version;
  }
  throw new Error(`QR payload too large for version ${MAX_VERSION}: ${byteLength} bytes`);
}

function buildCodewords(bytes: number[], version: number): number[] {
  const capacity = dataCodewordCount(version);
  const countBits = version >= 10 ? COUNT_BITS_LARGE : COUNT_BITS_SMALL;
  const buffer = new BitBuffer();
  buffer.push(0b0100, 4); // byte mode
  buffer.push(bytes.length, countBits);
  for (const byte of bytes) buffer.push(byte, 8);
  // Terminator, then pad to a byte boundary and alternate pad codewords.
  const capacityBits = capacity * 8;
  const terminator = Math.min(4, capacityBits - buffer.length);
  buffer.push(0, terminator);
  while (buffer.length % 8 !== 0) buffer.bits.push(0);

  const data = new Array<number>(capacity).fill(0);
  for (let i = 0; i < buffer.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | (buffer.bits[i + j] ?? 0);
    data[i / 8] = byte;
  }
  const pads = [0xec, 0x11];
  for (let i = buffer.length / 8, p = 0; i < capacity; i++, p++) {
    data[i] = pads[p % 2]!;
  }

  const spec = specFor(version);
  const blocks: number[][] = [];
  let offset = 0;
  for (const [count, codewords] of spec.groups) {
    for (let i = 0; i < count; i++) {
      blocks.push(data.slice(offset, offset + codewords));
      offset += codewords;
    }
  }
  const ecc = blocks.map((block) => rsRemainder(block, spec.ec));

  const out: number[] = [];
  const maxData = Math.max(...blocks.map((block) => block.length));
  for (let i = 0; i < maxData; i++) {
    for (const block of blocks) {
      if (i < block.length) out.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.ec; i++) {
    for (const block of ecc) out.push(block[i]!);
  }
  return out;
}

// ---------------------------------------------------------------- matrix
type Cell = boolean | null;

function makeGrid(size: number): Cell[][] {
  return Array.from({ length: size }, () => new Array<Cell>(size).fill(null));
}

function drawFinder(grid: Cell[][], row: number, col: number): void {
  const size = grid.length;
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const r = row + dy;
      const c = col + dx;
      if (r < 0 || c < 0 || r >= size || c >= size) continue;
      const distance = Math.max(Math.abs(dy), Math.abs(dx));
      grid[r]![c] = distance === 2 || distance === 4 ? false : true;
    }
  }
}

function drawAlignment(grid: Cell[][], centerRow: number, centerCol: number): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const distance = Math.max(Math.abs(dy), Math.abs(dx));
      grid[centerRow + dy]![centerCol + dx] = distance !== 1;
    }
  }
}

/** Reserve the format areas so data placement skips them. */
function reserveFormat(grid: Cell[][], size: number): void {
  for (let i = 0; i < 9; i++) {
    if (grid[8]![i] === null) grid[8]![i] = false;
    if (grid[i]![8] === null) grid[i]![8] = false;
  }
  for (let i = 0; i < 8; i++) {
    if (grid[8]![size - 1 - i] === null) grid[8]![size - 1 - i] = false;
    if (grid[size - 1 - i]![8] === null) grid[size - 1 - i]![8] = false;
  }
  grid[size - 8]![8] = true;
}

function drawFormatBits(
  grid: Cell[][],
  size: number,
  mask: number,
): void {
  // EC level M = 0b00 in the format field.
  const data = mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (index: number) => ((bits >>> index) & 1) === 1;

  for (let i = 0; i <= 5; i++) grid[i]![8] = bit(i);
  grid[7]![8] = bit(6);
  grid[8]![8] = bit(7);
  grid[8]![7] = bit(8);
  for (let i = 9; i < 15; i++) grid[8]![14 - i] = bit(i);

  for (let i = 0; i < 8; i++) grid[8]![size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) grid[size - 15 + i]![8] = bit(i);
  grid[size - 8]![8] = true;
}

function drawVersionBits(grid: Cell[][], size: number, version: number): void {
  if (version < 7) return;
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const bit = ((bits >>> i) & 1) === 1;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    grid[a]![b] = bit;
    grid[b]![a] = bit;
  }
}

function placeData(grid: Cell[][], size: number, codewords: number[]): void {
  const bits: number[] = [];
  for (const codeword of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((codeword >>> i) & 1);
  }
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical++) {
      for (let offset = 0; offset < 2; offset++) {
        const col = right - offset;
        const upward = ((right + 1) & 2) === 0;
        const row = upward ? size - 1 - vertical : vertical;
        if (grid[row]![col] !== null) continue;
        grid[row]![col] = index < bits.length ? bits[index] === 1 : false;
        index++;
      }
    }
  }
}

const MASKS: Array<(row: number, col: number) => boolean> = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function applyMask(
  grid: Cell[][],
  isFunction: boolean[][],
  size: number,
  mask: number,
): boolean[][] {
  const out: boolean[][] = [];
  for (let row = 0; row < size; row++) {
    const line: boolean[] = [];
    for (let col = 0; col < size; col++) {
      const base = grid[row]![col] === true;
      const flip = !isFunction[row]![col] && MASKS[mask]!(row, col);
      line.push(base !== flip);
    }
    out.push(line);
  }
  return out;
}

function penalty(modules: boolean[][], size: number): number {
  let score = 0;
  // Rule 1: runs of five or more same-colour modules.
  for (let i = 0; i < size; i++) {
    let rowRun = 1;
    let colRun = 1;
    for (let j = 1; j < size; j++) {
      if (modules[i]![j] === modules[i]![j - 1]) {
        rowRun++;
      } else {
        if (rowRun >= 5) score += 3 + (rowRun - 5);
        rowRun = 1;
      }
      if (modules[j]![i] === modules[j - 1]![i]) {
        colRun++;
      } else {
        if (colRun >= 5) score += 3 + (colRun - 5);
        colRun = 1;
      }
    }
    if (rowRun >= 5) score += 3 + (rowRun - 5);
    if (colRun >= 5) score += 3 + (colRun - 5);
  }
  // Rule 2: 2x2 blocks of one colour.
  for (let row = 0; row < size - 1; row++) {
    for (let col = 0; col < size - 1; col++) {
      const value = modules[row]![col];
      if (
        modules[row]![col + 1] === value &&
        modules[row + 1]![col] === value &&
        modules[row + 1]![col + 1] === value
      ) {
        score += 3;
      }
    }
  }
  // Rule 3: finder-like 1:1:3:1:1 patterns with four light modules.
  const patternA = [true, false, true, true, true, false, true, false, false, false, false];
  const patternB = [false, false, false, false, true, false, true, true, true, false, true];
  const matches = (line: boolean[], start: number, pattern: boolean[]) => {
    for (let k = 0; k < pattern.length; k++) {
      if (line[start + k] !== pattern[k]!) return false;
    }
    return true;
  };
  for (let row = 0; row < size; row++) {
    for (let col = 0; col + 11 <= size; col++) {
      if (matches(modules[row]!, col, patternA) || matches(modules[row]!, col, patternB)) {
        score += 40;
      }
    }
  }
  for (let col = 0; col < size; col++) {
    const line = modules.map((row) => row[col] ?? false);
    for (let row = 0; row + 11 <= size; row++) {
      if (matches(line, row, patternA) || matches(line, row, patternB)) {
        score += 40;
      }
    }
  }
  // Rule 4: dark/light balance.
  let dark = 0;
  for (const line of modules) for (const value of line) if (value) dark++;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

export type QROptions = {
  /** Force a version (mainly for tests); otherwise the smallest fit is used. */
  version?: number;
  /** Force a mask 0-7 (mainly for tests); otherwise the best score wins. */
  mask?: number;
};

export function encodeQR(text: string, options: QROptions = {}): QRMatrix {
  const bytes = utf8Bytes(text);
  const version = options.version ?? chooseVersion(bytes.length);

  const size = version * 4 + 17;
  const grid = makeGrid(size);

  // Timing patterns.
  for (let i = 0; i < size; i++) {
    grid[6]![i] = i % 2 === 0;
    grid[i]![6] = i % 2 === 0;
  }
  // Finder patterns (with separators) at three corners.
  drawFinder(grid, 3, 3);
  drawFinder(grid, 3, size - 4);
  drawFinder(grid, size - 4, 3);
  // Alignment patterns, skipping the three finder corners.
  const positions = ALIGNMENT[version] ?? [];
  const last = positions.length - 1;
  for (let i = 0; i < positions.length; i++) {
    for (let j = 0; j < positions.length; j++) {
      // The three finder corners have no alignment pattern; every other
      // combination does, including ones that sit on the timing lines.
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) {
        continue;
      }
      drawAlignment(grid, positions[i]!, positions[j]!);
    }
  }
  reserveFormat(grid, size);
  drawVersionBits(grid, size, version);
  const isFunction = grid.map((line) => line.map((cell) => cell !== null));
  placeData(grid, size, buildCodewords(bytes, version));

  let bestMask = options.mask ?? 0;
  if (options.mask === undefined) {
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const candidate = applyMask(grid, isFunction, size, mask);
      drawFormatBits(candidate, size, mask);
      const score = penalty(candidate, size);
      if (score < bestScore) {
        bestScore = score;
        bestMask = mask;
      }
    }
  }
  const best = applyMask(grid, isFunction, size, bestMask);
  drawFormatBits(best, size, bestMask);
  return { version, size, modules: best };
}

/** SVG path for the dark modules, in module units (viewBox 0 0 size size). */
export function qrPath(matrix: QRMatrix): string {
  const parts: string[] = [];
  for (let row = 0; row < matrix.size; row++) {
    const line = matrix.modules[row]!;
    let col = 0;
    while (col < matrix.size) {
      if (!line[col]!) {
        col++;
        continue;
      }
      const start = col;
      while (col < matrix.size && line[col]!) col++;
      parts.push(`M${start} ${row}h${col - start}v1h-${col - start}z`);
    }
  }
  return parts.join("");
}
