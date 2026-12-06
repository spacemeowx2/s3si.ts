import { assertEquals } from "../../dev_deps.ts";
import {
  browserCanPlayVideoCodec,
  fileRangeResponse,
  parseByteRange,
  parseMediaProbe,
} from "./media.ts";

Deno.test("parseMediaProbe reads codecs and duration from ffmpeg stderr", () => {
  const probe = parseMediaProbe(`
Input #0, matroska,webm, from 'battle.mkv':
  Duration: 00:04:12.34, start: 0.000000, bitrate: 8123 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(tv, bt709), 1920x1080, 60 fps
  Stream #0:1: Audio: aac (LC), 48000 Hz, stereo, fltp, 160 kb/s
`);
  assertEquals(probe.videoCodec, "h264");
  assertEquals(probe.audioCodec, "aac");
  assertEquals(probe.durationSec, 252.34);
  assertEquals(probe.browserPlayable, true);
});

Deno.test("parseMediaProbe marks HEVC as needing a transcode", () => {
  const probe = parseMediaProbe(`
  Duration: 00:00:10.00, start: 0.000000, bitrate: 1000 kb/s
  Stream #0:0: Video: hevc (Main), yuv420p(tv), 1920x1080, 60 fps
`);
  assertEquals(probe.videoCodec, "hevc");
  assertEquals(probe.browserPlayable, false);
});

Deno.test("browserCanPlayVideoCodec keeps unknown codecs on the remux path", () => {
  assertEquals(browserCanPlayVideoCodec("H264"), true);
  assertEquals(browserCanPlayVideoCodec("vp9"), true);
  assertEquals(browserCanPlayVideoCodec("hevc"), false);
  assertEquals(browserCanPlayVideoCodec("mpeg4"), false);
  assertEquals(browserCanPlayVideoCodec(""), true);
});

Deno.test("parseByteRange reads start-end, open-ended and suffix ranges", () => {
  assertEquals(parseByteRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assertEquals(parseByteRange("bytes=100-", 1000), { start: 100, end: 999 });
  assertEquals(parseByteRange("bytes=-50", 1000), { start: 950, end: 999 });
  // An end past EOF is clamped; browsers rely on that for the last probe.
  assertEquals(parseByteRange("bytes=900-5000", 1000), {
    start: 900,
    end: 999,
  });
});

Deno.test("parseByteRange rejects unsatisfiable or malformed ranges", () => {
  assertEquals(parseByteRange("bytes=", 1000), null);
  assertEquals(parseByteRange("bytes=-", 1000), null);
  assertEquals(parseByteRange("bytes=abc-def", 1000), null);
  assertEquals(parseByteRange("bytes=1000-1200", 1000), null);
  assertEquals(parseByteRange("bytes=50-10", 1000), null);
  assertEquals(parseByteRange("items=0-10", 1000), null);
  assertEquals(parseByteRange("bytes=-0", 1000), null);
});

Deno.test("fileRangeResponse answers 206 with the exact body slice", async () => {
  const dir = await Deno.makeTempDir({ prefix: "s3si-media-" });
  const path = `${dir}/clip.mp4`;
  const data = new Uint8Array(256);
  for (let i = 0; i < data.length; i++) data[i] = i;
  await Deno.writeFile(path, data);
  try {
    const partial = await fileRangeResponse(
      path,
      "video/mp4",
      "GET",
      "bytes=10-19",
    );
    assertEquals(partial.status, 206);
    assertEquals(partial.headers.get("content-range"), "bytes 10-19/256");
    assertEquals(partial.headers.get("content-length"), "10");
    assertEquals(partial.headers.get("accept-ranges"), "bytes");
    assertEquals(partial.headers.get("content-type"), "video/mp4");
    const slice = new Uint8Array(await partial.arrayBuffer());
    assertEquals([...slice], [...data.subarray(10, 20)]);

    const full = await fileRangeResponse(path, "video/mp4", "GET", null);
    assertEquals(full.status, 200);
    assertEquals(full.headers.get("content-range"), null);
    assertEquals(full.headers.get("content-length"), "256");
    assertEquals(new Uint8Array(await full.arrayBuffer()).length, 256);

    const head = await fileRangeResponse(
      path,
      "video/mp4",
      "HEAD",
      "bytes=0-9",
    );
    assertEquals(head.status, 206);
    assertEquals(head.headers.get("content-length"), "10");
    assertEquals(head.body, null);

    const bad = await fileRangeResponse(
      path,
      "video/mp4",
      "GET",
      "bytes=900-1000",
    );
    assertEquals(bad.status, 416);
    assertEquals(bad.headers.get("content-range"), "bytes */256");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});
