/**
 * `/media` byte-range plumbing for the replay player.
 *
 * The browser `<video>` element seeks by issuing `Range: bytes=...` requests,
 * so a replay of an mp4/webm recording must answer 206 with an exact
 * `Content-Range` and body slice.  This module owns that math and the file
 * stream; `server.ts` decides which files are served natively and which are
 * transmuxed by ffmpeg instead.
 */

/** Parse one `Range: bytes=a-b` header against a known file size. */
export function parseByteRange(
  header: string,
  size: number,
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startText, endText] = match;
  if (!startText && !endText) return null;
  let start: number;
  let end: number;
  if (!startText) {
    // Suffix range: the last N bytes.
    const suffix = Number(endText);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    end = Math.min(end, size - 1);
  }
  if (start < 0 || start > end || start >= size) return null;
  return { start, end };
}

/**
 * Result of `ffmpeg -i <file>`, which is enough to decide whether a recording
 * can be remuxed (`-c:v copy`) or must be re-encoded for the browser.
 */
export type MediaProbe = {
  videoCodec: string;
  audioCodec: string;
  durationSec: number | null;
  browserPlayable: boolean;
};

// A remuxed fragmented MP4 is played by Chromium/WebView2. H.264 is the OBS
// default; VP8/VP9/AV1 are also decodable there. HEVC and MPEG-4 Part 2 are
// not, so those fall back to an H.264 transcode.
const BROWSER_VIDEO_CODECS = new Set(["h264", "vp8", "vp9", "av1"]);

/** An unknown codec still tries the cheap remux first; the player falls back. */
export function browserCanPlayVideoCodec(codec: string): boolean {
  const value = codec.trim().toLowerCase();
  return value === "" || BROWSER_VIDEO_CODECS.has(value);
}

/** Parse the stream lines ffmpeg writes for `ffmpeg -i <file>`. */
export function parseMediaProbe(stderr: string): MediaProbe {
  const video =
    /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Video: ([a-zA-Z0-9_]+)/
      .exec(stderr);
  const audio =
    /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Audio: ([a-zA-Z0-9_]+)/
      .exec(stderr);
  const duration = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const videoCodec = video?.[1]?.toLowerCase() ?? "";
  let durationSec: number | null = null;
  if (duration) {
    durationSec = Number(duration[1]) * 3600 +
      Number(duration[2]) * 60 +
      Number(duration[3]);
    if (!Number.isFinite(durationSec)) durationSec = null;
  }
  return {
    videoCodec,
    audioCodec: audio?.[1]?.toLowerCase() ?? "",
    durationSec,
    browserPlayable: browserCanPlayVideoCodec(videoCodec),
  };
}

/**
 * Stream a file (or one byte range of it) with `Accept-Ranges: bytes`.
 *
 * A missing/unsatisfiable range header yields 200 for a missing header and
 * 416 for one that cannot be satisfied, which is what browsers and ffmpeg's
 * own probe expect.
 */
export async function fileRangeResponse(
  path: string,
  type: string,
  method: string,
  rangeHeader: string | null,
): Promise<Response> {
  const size = (await Deno.stat(path)).size;
  let range: { start: number; end: number } | null = null;
  if (rangeHeader) {
    range = parseByteRange(rangeHeader, size);
    if (!range) {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${size}` },
      });
    }
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? Math.max(0, size - 1);
  const length = size === 0 ? 0 : end - start + 1;
  const headers = new Headers({
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "content-length": String(length),
  });
  if (range) headers.set("content-range", `bytes ${start}-${end}/${size}`);
  const status = range ? 206 : 200;
  if (method === "HEAD" || length === 0) {
    return new Response(null, { status, headers });
  }

  const file = await Deno.open(path, { read: true });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      file.close();
    } catch {
      // The stream reader already closed the resource (Deno.FsFile.readable
      // closes on cancel), so a second close is expected to fail.
    }
  };
  if (start > 0) {
    try {
      await file.seek(start, Deno.SeekMode.Start);
    } catch (error) {
      close();
      throw error;
    }
  }
  const reader = file.readable.getReader();
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent >= length) {
        controller.close();
        close();
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          close();
          return;
        }
        const take = Math.min(value.length, length - sent);
        sent += take;
        controller.enqueue(
          take === value.length ? value : value.subarray(0, take),
        );
        if (sent >= length) {
          controller.close();
          close();
        }
      } catch (error) {
        close();
        controller.error(error);
      }
    },
    cancel(reason) {
      close();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(body, { status, headers });
}
