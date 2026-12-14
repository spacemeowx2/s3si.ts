/**
 * Nominal units for the live analyzer.
 *
 * The six defects behind the 13-recording assist AB (D0–D3 in the PR body) all
 * had the same shape: a plain `number` that meant one thing was fed to code
 * that expected another.  `frame.t` (a clock that keeps running while the
 * playfield is hidden) was subtracted from a pause-corrected episode time; a
 * normalised x (`0..1` of the frame *width*) was multiplied by the frame
 * *height*; an episode's `startT` was compared with an enemy death that never
 * left the analyzer clock.  None of those are numeric errors, so every test
 * stayed green.
 *
 * These brands make each unit a distinct compile-time type.  A `number` is not
 * a `PlayfieldTimeSec`, `NormX` is not `NormY`, a `PxX` is not a `PxY`, and the
 * only way to cross between them is one of the explicit conversions below.  A
 * swapped clock or a 16:9 axis mix is a `deno task check` failure instead of a
 * silent zero-assist recording.
 *
 * The brands are erased at runtime: `wallSec` / `normX` are casts, not
 * validation.  Untyped input (JSON, OCR text, ONNX tensors) is validated at its
 * own boundary — `decodeYolo()` drops non-finite or out-of-frame boxes before
 * branding them, and the trace replay validates its fixture.
 */

declare const unitBrand: unique symbol;

type Unit<T, Tag extends string> = T & { readonly [unitBrand]: Tag };

// ---------------------------------------------------------------------------
// Clocks
// ---------------------------------------------------------------------------

/**
 * The analyzer clock: seconds since capture start.
 *
 * This is `frame.t` and the timeline every emitted event, OCR cache stamp and
 * overlay row uses.  It keeps running while the game hides the playfield and it
 * can restart on a camera reconnect, so it is *not* a causal clock.
 */
export type WallTimeSec = Unit<number, "WallTimeSec">;

/**
 * The playfield clock: `WallTimeSec` minus every interval the playfield was
 * hidden (open map, death cam, menu, result screen).
 *
 * It is monotonic and it only advances while the playfield is actually
 * visible, which is what makes `maxGapSeconds` / `maxAgeSeconds` mean what they
 * say.  Episode tracking and enemy-death pairing must only ever be fed this
 * clock; `PlayfieldClock` is the one producer.
 */
export type PlayfieldTimeSec = Unit<number, "PlayfieldTimeSec">;

/** Either clock, for helpers that only subtract two instants of the same one. */
export type TimeSec = WallTimeSec | PlayfieldTimeSec;

/** Seconds on the analyzer clock. */
export const wallSec = (value: number): WallTimeSec => value as WallTimeSec;

/** Seconds on the playfield clock. */
export const playfieldSec = (value: number): PlayfieldTimeSec =>
  value as PlayfieldTimeSec;

/**
 * `later - earlier`, in seconds.
 *
 * Mixing the two clocks here is still a plain subtraction, so the type is not
 * a guard by itself; the guard is that no function accepts a time from the
 * other clock in the first place.  Use this instead of a raw `-` so the
 * subtraction names which two instants are being compared.
 */
export const secondsBetween = (later: TimeSec, earlier: TimeSec): number =>
  later - earlier;

/** Shift an instant forward (or back, with a negative delta) within its clock. */
export const plusSeconds = <T extends TimeSec>(t: T, delta: number): T =>
  (t + delta) as T;

// ---------------------------------------------------------------------------
// Normalised coordinates
// ---------------------------------------------------------------------------

/** Horizontal coordinate in the marker crop, `0` = left edge, `1` = right. */
export type NormX = Unit<number, "NormX">;

/** Vertical coordinate in the marker crop, `0` = top edge, `1` = bottom. */
export type NormY = Unit<number, "NormY">;

/** Horizontal displacement in normalised units (already a difference). */
export type NormDX = Unit<number, "NormDX">;

/** Vertical displacement in normalised units (already a difference). */
export type NormDY = Unit<number, "NormDY">;

export const normX = (value: number): NormX => value as NormX;
export const normY = (value: number): NormY => value as NormY;
export const normDX = (value: number): NormDX => value as NormDX;
export const normDY = (value: number): NormDY => value as NormDY;

/** A marker centre in normalised coordinates. */
export type NormPoint = { readonly x: NormX; readonly y: NormY };

// ---------------------------------------------------------------------------
// Pixels
// ---------------------------------------------------------------------------

/** A length in pixels. */
export type Px = Unit<number, "Px">;

/** A length in pixels along the frame's horizontal axis (its width). */
export type PxX = Unit<number, "PxX">;

/** A length in pixels along the frame's vertical axis (its height). */
export type PxY = Unit<number, "PxY">;

export const px = (value: number): Px => value as Px;
export const pxX = (value: number): PxX => value as PxX;
export const pxY = (value: number): PxY => value as PxY;

/**
 * The pixel geometry of one analysed frame.
 *
 * Spelled with named fields so a caller cannot pass the height where the width
 * belongs: `distancePx()` reads both and applies each to its own axis.
 */
export type FrameSize = { readonly width: PxX; readonly height: PxY };

export const frameSize = (width: number, height: number): FrameSize => ({
  width: pxX(width),
  height: pxY(height),
});

/**
 * Project a normalised x coordinate onto the frame: `x * width`.
 *
 * `x` is normalised by the width, so the second argument must be the width —
 * the `PxX` brand rejects `frame.height` (the PR #167 bug, where scaling x by
 * the height widened the radius by the 16:9 aspect).
 */
export const normXToPx = (x: NormX, frameWidth: PxX): PxX =>
  pxX(x * frameWidth);

/** Project a normalised y coordinate onto the frame: `y * height`. */
export const normYToPx = (y: NormY, frameHeight: PxY): PxY =>
  pxY(y * frameHeight);

/** Project a horizontal displacement: `dx * width`. */
export const normDXToPx = (dx: NormDX, frameWidth: PxX): PxX =>
  pxX(dx * frameWidth);

/** Project a vertical displacement: `dy * height`. */
export const normDYToPx = (dy: NormDY, frameHeight: PxY): PxY =>
  pxY(dy * frameHeight);

/** Euclidean length of an axis-correct pixel offset. */
export const hypotPx = (dx: PxX, dy: PxY): Px => px(Math.hypot(dx, dy));

/**
 * Distance between two normalised points, in pixels of this frame.
 *
 * This is the only supported way to measure a marker distance: each axis is
 * scaled by its own dimension, so the result cannot silently become a 16:9
 * stretched radius.
 */
export function distancePx(a: NormPoint, b: NormPoint, frame: FrameSize): Px {
  return hypotPx(
    normDXToPx(normDX(a.x - b.x), frame.width),
    normDYToPx(normDY(a.y - b.y), frame.height),
  );
}

/** A threshold expressed as a fraction of the frame height, in pixels. */
export const pctOfHeight = (pct: number, frame: FrameSize): PxY =>
  pxY(pct * frame.height);
