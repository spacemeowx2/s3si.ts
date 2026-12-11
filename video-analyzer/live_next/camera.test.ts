import { assertEquals, fail } from "../../dev_deps.ts";
import {
  bufferedFrameStream,
  cameraArgs,
  cameraFilterGraph,
  latestFrameStream,
  parseCaptureSource,
  readCameraFrames,
} from "./camera.ts";

Deno.test("parseCaptureSource keeps DirectShow names on Windows", () => {
  assertEquals(parseCaptureSource("OBS Virtual Camera", "windows"), {
    backend: "dshow",
    input: "OBS Virtual Camera",
  });
});

Deno.test("parseCaptureSource maps Linux devices and displays", () => {
  assertEquals(parseCaptureSource("v4l2:/dev/video2", "linux"), {
    backend: "v4l2",
    input: "/dev/video2",
  });
  assertEquals(parseCaptureSource("/dev/video0", "linux"), {
    backend: "v4l2",
    input: "/dev/video0",
  });
  assertEquals(parseCaptureSource("x11grab::0.0@1920x1080", "linux"), {
    backend: "x11grab",
    input: ":0.0",
    size: "1920x1080",
  });
  assertEquals(parseCaptureSource(":99", "linux"), {
    backend: "x11grab",
    input: ":99",
  });
});

Deno.test("cameraArgs uses V4L2 for a Linux capture card", () => {
  const args = cameraArgs({ device: "v4l2:/dev/video2", platform: "linux" });
  const at = args.indexOf("-i");
  assertEquals(args.slice(at - 3, at + 2), [
    "512",
    "-f",
    "v4l2",
    "-i",
    "/dev/video2",
  ]);
  assertEquals(args.includes("dshow"), false);
});

Deno.test("cameraArgs uses x11grab for a Linux display", () => {
  const args = cameraArgs({
    device: "x11grab::99@1920x1080",
    platform: "linux",
  });
  const at = args.indexOf("-i");
  assertEquals(args[at + 1], ":99");
  assertEquals(args.includes("x11grab"), true);
  assertEquals(args.includes("1920x1080"), true);
  assertEquals(args.includes("dshow"), false);
});

Deno.test("parseCaptureSource maps macOS AVFoundation indices", () => {
  assertEquals(parseCaptureSource("avfoundation:0", "darwin"), {
    backend: "avfoundation",
    input: "0:none",
  });
  assertEquals(parseCaptureSource("avfoundation:2:1", "darwin"), {
    backend: "avfoundation",
    input: "2:1",
  });
  assertEquals(parseCaptureSource("1", "darwin"), {
    backend: "avfoundation",
    input: "1:none",
  });
});

Deno.test("cameraArgs uses AVFoundation for a macOS capture device", () => {
  const args = cameraArgs({ device: "avfoundation:1", platform: "darwin" });
  const at = args.indexOf("-i");
  assertEquals(args.slice(at - 6, at + 2), [
    "-thread_queue_size",
    "512",
    "-f",
    "avfoundation",
    "-framerate",
    "30",
    "-i",
    "1:none",
  ]);
  assertEquals(args.includes("dshow"), false);
  assertEquals(args.includes("v4l2"), false);
});

Deno.test("readCameraFrames fails fast when ffmpeg never emits a frame", async () => {
  // A camera that never starts (or a denied macOS camera grant) leaves
  // ffmpeg waiting on a stream with no frames. A fake ffmpeg that sleeps and
  // prints nothing must trip firstFrameTimeoutMs instead of hanging the
  // overlay. Shell scripts are not executable on Windows; skip there.
  if (Deno.build.os === "windows") return;
  const dir = await Deno.makeTempDir({ prefix: "s3si-noframe-" });
  const fake = `${dir}/ffmpeg`;
  await Deno.writeTextFile(fake, "#!/bin/sh\nexec sleep 30\n");
  await Deno.chmod(fake, 0o755);
  const previous = Deno.env.get("S3SI_FFMPEG");
  Deno.env.set("S3SI_FFMPEG", fake);
  let error: Error | null = null;
  try {
    for await (
      const _frame of readCameraFrames({
        device: "avfoundation:0",
        platform: "darwin",
        firstFrameTimeoutMs: 250,
      })
    ) {
      fail("a fake ffmpeg cannot produce a frame");
    }
  } catch (caught) {
    error = caught instanceof Error ? caught : new Error(String(caught));
  } finally {
    if (previous === undefined) Deno.env.delete("S3SI_FFMPEG");
    else Deno.env.set("S3SI_FFMPEG", previous);
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
  if (!error) {
    fail("readCameraFrames should reject after the first-frame timeout");
  }
  assertEquals(error.message.includes("produced no video frames"), true);
  assertEquals(error.message.includes("firstFrameTimeoutMs"), false);
});

Deno.test("cameraFilterGraph keeps the 11-region composite with team crops", () => {
  const graph = cameraFilterGraph(10, true);
  // 8 base + objective + rule + assist marker.
  assertEquals(graph.includes("split=11"), true);
  assertEquals(graph.includes("vstack=inputs=11"), true);
  assertEquals(graph.includes("[to]"), true);
  assertEquals(graph.includes("[ma]"), true);
  assertEquals(graph.includes("[en]"), true);
  assertEquals(graph.includes("[ob]"), true);
  assertEquals(graph.includes("[ru]"), true);
  assertEquals(graph.includes("[mk]scale=640:360"), true);
});

Deno.test("cameraFilterGraph drops the 3 team crops with includeTeam=false", () => {
  const graph = cameraFilterGraph(10, false);
  // The top HUD strip stays: the assist gate needs the four enemy icons.
  assertEquals(graph.includes("split=9"), true);
  assertEquals(graph.includes("vstack=inputs=9"), true);
  assertEquals(graph.includes("[to]"), true);
  assertEquals(graph.includes("[ma]"), false);
  assertEquals(graph.includes("[en]"), false);
  assertEquals(graph.includes("[ob]"), true);
  assertEquals(graph.includes("[ru]"), true);
  assertEquals(graph.includes("[mk]scale=640:360"), true);
});

Deno.test("cameraFilterGraph packs the native top tiles with includeHi", () => {
  const graph = cameraFilterGraph(10, true, undefined, true);
  assertEquals(graph.includes("split=12"), true);
  assertEquals(graph.includes("vstack=inputs=12"), true);
  assertEquals(graph.includes("crop=140:104:110:8"), true);
  assertEquals(graph.includes("crop=140:104:874:8"), true);
  assertEquals(graph.includes("[hir0][hir1]vstack=inputs=2"), true);
  assertEquals(graph.includes("format=bgr24[hi]"), true);
  // Without the flag the native row is absent.
  const plain = cameraFilterGraph(10, true);
  assertEquals(plain.includes("[hi]"), false);
  assertEquals(plain.includes("split=12"), false);
});

Deno.test("cameraFilterGraph keeps the native tiles without team crops", () => {
  const graph = cameraFilterGraph(10, false, undefined, true);
  assertEquals(graph.includes("split=10"), true);
  assertEquals(graph.includes("vstack=inputs=10"), true);
  assertEquals(graph.includes("[hi]"), true);
  // The small top strip stays for the assist gate.
  assertEquals(graph.includes("[to]"), true);
  assertEquals(graph.includes("[mk]scale=640:360"), true);
});

Deno.test("latestFrameStream drops stale frames and keeps the newest", async () => {
  // Deterministic handshake: let the consumer receive item 0, then burst items
  // 1..10 before the consumer resumes so intermediate frames must be dropped
  // regardless of event-loop/timer jitter.
  let releaseProducer!: () => void;
  const producerGate = new Promise<void>((resolve) => {
    releaseProducer = resolve;
  });
  let burstDone!: () => void;
  const consumerGate = new Promise<void>((resolve) => {
    burstDone = resolve;
  });

  async function* source(): AsyncGenerator<number> {
    yield 0;
    await producerGate;
    for (let i = 1; i <= 10; i++) yield i;
    burstDone();
  }

  const seen: Array<{ item: number; dropped: number }> = [];
  for await (const frame of latestFrameStream(source())) {
    seen.push({ item: frame.item, dropped: frame.dropped });
    if (seen.length === 1) {
      releaseProducer();
      await consumerGate;
    }
  }

  assertEquals(seen.length, 2);
  assertEquals(seen[0].item, 0);
  assertEquals(seen[1].item, 10);
  assertEquals(seen[1].dropped, 9);
});

Deno.test("latestFrameStream terminates cleanly with a fast source", async () => {
  async function* source(): AsyncGenerator<string> {
    yield "a";
    yield "b";
    yield "c";
  }

  const seen: string[] = [];
  for await (const frame of latestFrameStream(source())) {
    seen.push(frame.item);
  }
  assertEquals(seen[seen.length - 1], "c");
});

Deno.test("bufferedFrameStream replays a burst inside maxFrames in FIFO order", async () => {
  // Same handshake as the mailbox test: the consumer takes item 0, then the
  // producer pushes 1..6 while the consumer is parked.  Six frames fit in an
  // 8-frame buffer, so nothing may be dropped.
  let releaseProducer!: () => void;
  const producerGate = new Promise<void>((resolve) => {
    releaseProducer = resolve;
  });
  let burstDone!: () => void;
  const consumerGate = new Promise<void>((resolve) => {
    burstDone = resolve;
  });

  async function* source(): AsyncGenerator<number> {
    yield 0;
    await producerGate;
    for (let i = 1; i <= 6; i++) yield i;
    burstDone();
  }

  const seen: Array<{ item: number; dropped: number; queueDepth: number }> = [];
  for await (const frame of bufferedFrameStream(source(), 8)) {
    seen.push({
      item: frame.item,
      dropped: frame.dropped,
      queueDepth: frame.queueDepth,
    });
    if (seen.length === 1) {
      releaseProducer();
      await consumerGate;
    }
  }

  assertEquals(seen.map((frame) => frame.item), [0, 1, 2, 3, 4, 5, 6]);
  assertEquals(seen.every((frame) => frame.dropped === 0), true);
  assertEquals(seen.map((frame) => frame.queueDepth), [0, 5, 4, 3, 2, 1, 0]);
});

Deno.test("bufferedFrameStream drops only the oldest frames past maxFrames", async () => {
  let releaseProducer!: () => void;
  const producerGate = new Promise<void>((resolve) => {
    releaseProducer = resolve;
  });
  let burstDone!: () => void;
  const consumerGate = new Promise<void>((resolve) => {
    burstDone = resolve;
  });

  async function* source(): AsyncGenerator<number> {
    yield 0;
    await producerGate;
    for (let i = 1; i <= 10; i++) yield i;
    burstDone();
  }

  const seen: Array<{ item: number; dropped: number; queueDepth: number }> = [];
  for await (const frame of bufferedFrameStream(source(), 4)) {
    seen.push({
      item: frame.item,
      dropped: frame.dropped,
      queueDepth: frame.queueDepth,
    });
    if (seen.length === 1) {
      releaseProducer();
      await consumerGate;
    }
  }

  // 10 frames into a 4-frame buffer: the newest contiguous window 7..10
  // survives and the six oldest (1..6) are dropped.
  assertEquals(seen.map((frame) => frame.item), [0, 7, 8, 9, 10]);
  assertEquals(seen.map((frame) => frame.dropped), [0, 6, 6, 6, 6]);
  assertEquals(seen.map((frame) => frame.queueDepth), [0, 3, 2, 1, 0]);
});

Deno.test("bufferedFrameStream unwinds promptly when aborted", async () => {
  const controller = new AbortController();
  let nextItem!: (v: number) => void;
  async function* source(): AsyncGenerator<number> {
    yield 0;
    while (true) {
      yield await new Promise<number>((resolve) => {
        nextItem = resolve;
      });
    }
  }

  const seen: number[] = [];
  for await (
    const frame of bufferedFrameStream(source(), 4, controller.signal)
  ) {
    seen.push(frame.item);
    controller.abort();
  }
  assertEquals(seen, [0]);
  // Release parked producer promise so no dangling resource leaks.
  nextItem?.(1);
});
