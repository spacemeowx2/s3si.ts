/** Measure OBS's own PNGs at half resolution. No screenshot of the desktop. */
import { crc32, inflateSync } from "node:zlib";

export const width = 960;
export const height = 540;

function paeth(a: number, b: number, c: number): number {
  const da = Math.abs(b - c),
    db = Math.abs(a - c),
    dc = Math.abs(a + b - c - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

// OBS 31's screenshot RPC uses a QImage::Format_RGBA8888. Decode the bounded,
// non-interlaced PNG on the host where OBS is running, without network installs.
export function decodeShot(png: Uint8Array): Uint8Array {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const parts: Uint8Array[] = [];
  const stride = width * 4;
  const size = (stride + 1) * height;
  if (
    png.length > size * 2 || png.length < 45 ||
    view.getBigUint64(0) !== 0x89504e470d0a1a0an ||
    view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452 ||
    view.getUint32(16) !== width || view.getUint32(20) !== height ||
    view.getUint16(24) !== 0x0806 || view.getUint16(26) !== 0 || png[28] !== 0
  ) throw new Error("Expected a 960x540 RGBA8 OBS PNG");
  let offset = 8;
  while (offset + 12 <= png.length) {
    const end = offset + 8 + view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (
      end + 4 > png.length ||
      crc32(png.subarray(offset + 4, end)) !== view.getUint32(end)
    ) throw new Error("Corrupt OBS PNG");
    if (type === 0x49444154) parts.push(png.subarray(offset + 8, end));
    if (type === 0x49454e44) break;
    offset = end + 4;
  }
  if (!parts.length || offset + 12 !== png.length) {
    throw new Error("Incomplete OBS PNG");
  }
  const data = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  const raw = inflateSync(data, { maxOutputLength: size });
  if (raw.length !== size) throw new Error("Wrong OBS PNG scanline length");
  const pixels = new Uint8Array(stride * height);
  let p = 0, i = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[i++];
    if (filter > 4) throw new Error("Invalid OBS PNG filter");
    for (let x = 0; x < stride; x++, p++, i++) {
      const a = x >= 4 ? pixels[p - 4] : 0;
      const b = y ? pixels[p - stride] : 0;
      const c = x >= 4 && y ? pixels[p - stride - 4] : 0;
      const predict = filter === 0
        ? 0
        : filter === 1
        ? a
        : filter === 2
        ? b
        : filter === 3
        ? (a + b) >> 1
        : paeth(a, b, c);
      pixels[p] = raw[i] + predict;
    }
  }
  return pixels;
}

function digit(frame: Uint8Array, i: number, kills: boolean) {
  const r = frame[i], g = frame[i + 1], b = frame[i + 2];
  if (frame[i + 3] < 225) return false;
  return kills
    ? r > 195 && g > 85 && g < 190 && r > g + 40 && b < 85
    : b > 190 && g > 100 && r > 60 && b > r + 65 && b > g + 30;
}

export function inspectShots(
  overlay: Uint8Array,
  program: Uint8Array,
  media?: Uint8Array,
) {
  if (
    overlay.length !== width * height * 4 || program.length !== overlay.length
  ) {
    throw new Error("Mismatched OBS screenshot dimensions");
  }
  if (media && media.length !== program.length) {
    throw new Error("Mismatched OBS screenshot dimensions");
  }
  let opaque = 0, game = 0, clearCenter = 0;
  const shades = new Set<number>();
  for (let i = 3; i < overlay.length; i += 4) {
    if (overlay[i] > 32) opaque++;
  }
  // Verify actual game pixels under the browser source, including when idle.
  for (let y = 150; y < 390; y += 3) {
    for (let x = 360; x < 720; x += 3) {
      const i = (y * width + x) * 4;
      if (overlay[i + 3] < 8) clearCenter++;
      if (program[i + 3] > 220) {
        const value = Math.max(program[i], program[i + 1], program[i + 2]);
        if (value > 30) game++;
        shades.add(value >> 4);
      }
    }
  }
  // Check opaque glyphs, away from the module labels, border and accent bars.
  // A source can itself render fine but be obscured on the actual program.
  // The results screen itself can have orange and blue in the score boxes.
  // Compare to the media source so only newly composited pixels count.
  let extraDigits = 0;
  function digits(x0: number, kills: boolean) {
    let source = 0, both = 0, inProgram = 0;
    for (let y = 26; y < 53; y++) {
      for (let x = x0; x < x0 + 54; x++) {
        const i = (y * width + x) * 4;
        const shown = digit(program, i, kills);
        if (shown) {
          inProgram++;
          if (media && !digit(media, i, kills)) extraDigits++;
        }
        if (digit(overlay, i, kills)) {
          source++;
          if (shown) both++;
        }
      }
    }
    return {
      source,
      inProgram,
      both,
      visible: source >= 35 && both >= source * 0.65,
    };
  }
  const kills = digits(37, true), deaths = digits(117, false);
  const gameVisible = clearCenter > 9200 && game > 960 && shades.size >= 4;
  return {
    opaque,
    game,
    shades: shades.size,
    clearCenter,
    kills,
    deaths,
    ...(media ? { extraDigits } : {}),
    visible: gameVisible && kills.visible && deaths.visible,
    // A real OBS 31.1.2 capture showed seven isolated differences on the
    // held results frame. Allow fewer than half a minimum 35-pixel glyph.
    // Without a media reference only positive visibility can be established.
    hidden: gameVisible && opaque === 0 && !!media && extraDigits <= 15,
  };
}
