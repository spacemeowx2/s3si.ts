import { assertEquals } from "../../dev_deps.ts";
import {
  bufferedFrameStream,
  cameraFilterGraph,
  latestFrameStream,
} from "./camera.ts";

Deno.test("cameraFilterGraph keeps the 8-region composite with team crops", () => {
  const graph = cameraFilterGraph(10, true);
  assertEquals(graph.includes("split=8"), true);
  assertEquals(graph.includes("vstack=inputs=8"), true);
  assertEquals(graph.includes("[to]"), true);
  assertEquals(graph.includes("[ma]"), true);
  assertEquals(graph.includes("[en]"), true);
});

Deno.test("cameraFilterGraph drops the 3 team crops with includeTeam=false", () => {
  const graph = cameraFilterGraph(10, false);
  assertEquals(graph.includes("split=5"), true);
  assertEquals(graph.includes("vstack=inputs=5"), true);
  assertEquals(graph.includes("[to]"), false);
  assertEquals(graph.includes("[ma]"), false);
  assertEquals(graph.includes("[en]"), false);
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
