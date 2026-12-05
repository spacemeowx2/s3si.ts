import { assertEquals } from "../../dev_deps.ts";
import { cameraFilterGraph, latestFrameStream } from "./camera.ts";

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
