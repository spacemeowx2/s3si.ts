import { assertEquals } from "../../dev_deps.ts";
import {
  browserCanPlayVideoCodec,
  faststartRemuxArgs,
  FaststartRemuxCache,
  fileRangeResponse,
  parseByteRange,
  parseMediaProbe,
  transcodeStream,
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

Deno.test("faststartRemuxArgs builds a seekable copy-video MP4 remux", () => {
  const args = faststartRemuxArgs("/clips/battle.mkv", "/tmp/replay.mp4");
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assertEquals(args.includes("/clips/battle.mkv"), true);
  assertEquals(args.at(-1), "/tmp/replay.mp4");
  assertEquals(value("-c:v"), "copy");
  assertEquals(value("-c:a"), "aac");
  assertEquals(value("-movflags"), "+faststart");
  assertEquals(value("-map"), "0:v:0");
  assertEquals(args.includes("0:a:0?"), true);
});

Deno.test("FaststartRemuxCache deduplicates concurrent remuxes and cleans up", async () => {
  const dir = await Deno.makeTempDir({ prefix: "s3si-remux-test-" });
  const input = `${dir}/clip.mkv`;
  await Deno.writeTextFile(input, "fake-mkv");
  let calls = 0;
  const cache = new FaststartRemuxCache(async (src, output) => {
    calls++;
    // Yield so concurrent callers overlap while the first remux is running.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await Deno.writeTextFile(output, `remux:${src}`);
  }, dir);
  try {
    const [a, b, c] = await Promise.all([
      cache.remux(input),
      cache.remux(input),
      cache.remux(input),
    ]);
    assertEquals(calls, 1);
    assertEquals(
      a.startsWith(dir + (Deno.build.os === "windows" ? "\\" : "/")),
      true,
    );
    assertEquals(a, b);
    assertEquals(b, c);
    assertEquals(await Deno.readTextFile(a), `remux:${input}`);
    assertEquals(cache.pendingDirs, 1);

    const partial = await fileRangeResponse(
      a,
      "video/mp4",
      "GET",
      "bytes=0-4",
    );
    assertEquals(partial.status, 206);
    assertEquals(partial.headers.get("accept-ranges"), "bytes");
    assertEquals(await partial.text(), "remux");

    cache.cleanupSync();
    assertEquals(cache.pendingDirs, 0);
    let exists = true;
    try {
      await Deno.stat(a);
    } catch {
      exists = false;
    }
    assertEquals(exists, false);
  } finally {
    cache.cleanupSync();
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("FaststartRemuxCache drops a failed remux and retries on the next request", async () => {
  const dir = await Deno.makeTempDir({ prefix: "s3si-remux-test-" });
  const input = `${dir}/clip.mkv`;
  await Deno.writeTextFile(input, "fake-mkv");
  let calls = 0;
  const cache = new FaststartRemuxCache(async (_src, output) => {
    calls++;
    if (calls === 1) throw new Error("ffmpeg failed");
    await Deno.writeTextFile(output, "ok");
  });
  try {
    let failed = false;
    try {
      await cache.remux(input);
    } catch {
      failed = true;
    }
    assertEquals(failed, true);
    assertEquals(cache.pendingDirs, 0);

    const output = await cache.remux(input);
    assertEquals(calls, 2);
    assertEquals(await Deno.readTextFile(output), "ok");
    assertEquals(cache.pendingDirs, 1);
  } finally {
    cache.cleanupSync();
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("paused H.264 streams do not drain FFmpeg and seeking cancels the old pipe", async () => {
  let pulls = 0;
  let killed = 0;
  let cancelled = "";
  const pipe = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array([++pulls]));
      if (pulls === 128) controller.close();
    },
    cancel(reason) {
      cancelled = reason;
    },
  }, { highWaterMark: 0 });
  const response = new Response(transcodeStream(pipe, () => killed++));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(pulls, 0);
  const reader = response.body!.getReader();
  assertEquals((await reader.read()).value, new Uint8Array([1]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(pulls, 1);
  await reader.cancel("seek");
  assertEquals(killed, 1);
  assertEquals(cancelled, "seek");
  assertEquals(pipe.locked, false);
});

Deno.test("disconnect while waiting for a transcoded keyframe closes the pending read", async () => {
  const started = Promise.withResolvers<void>();
  const pipe = new ReadableStream<Uint8Array>({
    pull() {
      started.resolve();
    },
  }, { highWaterMark: 0 });
  let stops = 0;
  const reader = transcodeStream(pipe, () => stops++).getReader();
  const pending = reader.read();
  await started.promise;
  await reader.cancel();
  assertEquals((await pending).done, true);
  assertEquals(pipe.locked, false);
  assertEquals(stops, 1);
});

Deno.test("FFmpeg EOF delivers all bytes and releases the reader without killing it", async () => {
  const pipe = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([7]));
      controller.enqueue(new Uint8Array([9]));
      controller.close();
    },
  });
  let stops = 0;
  const body = new Response(transcodeStream(pipe, () => stops++));
  assertEquals(await body.bytes(), new Uint8Array([7, 9]));
  assertEquals(pipe.locked, false);
  assertEquals(stops, 0);
});
