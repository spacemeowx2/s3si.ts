/**
 * Minimal grayscale PNG encoder for the kill-card image sent to the vision
 * model.
 *
 * The bottom card is 64x620; a 4x nearest-neighbor upscale makes the stylized
 * glyphs easier for the vision model without adding an image dependency.
 */

import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32(value: number): number[] {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ];
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  out.set(u32(data.length), 0);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(typeBytes, 0);
  crcInput.set(data, 4);
  out.set(u32(crc32(crcInput)), 8 + data.length);
  return out;
}

export function pixelsToPngDataUrl(
  pixels: Uint8Array,
  width: number,
  height: number,
  scale = 4,
): string {
  const w = width * scale;
  const h = height * scale;
  const raw = new Uint8Array((w + 1) * h);
  for (let y = 0; y < h; y++) {
    const srcY = Math.floor(y / scale);
    const row = y * (w + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x] = pixels[srcY * width + Math.floor(x / scale)];
    }
  }

  const ihdr = new Uint8Array([
    ...u32(w),
    ...u32(h),
    8,
    0,
    0,
    0,
    0,
  ]);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(raw))),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }

  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}

/**
 * True-color RGB PNG encoder from an OpenCV/ffmpeg BGR buffer.
 * Preserves color contrast around stylized Splatoon glyphs and tiny kana
 * dakuten/handakuten marks that grayscale compression can blur.
 */
export function bgrToPngDataUrl(
  bgr: Uint8Array,
  width: number,
  height: number,
  scale = 3,
): string {
  const w = width * scale;
  const h = height * scale;
  const stride = w * 3 + 1;
  const raw = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const srcY = Math.floor(y / scale);
    const row = y * stride;
    raw[row] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const src = (srcY * width + Math.floor(x / scale)) * 3;
      const dst = row + 1 + x * 3;
      raw[dst] = bgr[src + 2]; // R
      raw[dst + 1] = bgr[src + 1]; // G
      raw[dst + 2] = bgr[src]; // B
    }
  }

  const ihdr = new Uint8Array([
    ...u32(w),
    ...u32(h),
    8, // bit depth
    2, // color type: truecolor RGB
    0,
    0,
    0,
  ]);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(raw))),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }

  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}
