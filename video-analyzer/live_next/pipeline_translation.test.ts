import { setImmediate } from "node:timers/promises";
import { assert, assertEquals } from "../../dev_deps.ts";
import type { NameReading } from "./llm-name.ts";
import { NameBook } from "./names.ts";
import { Crop } from "./ocr.ts";
import { NameTranslationQueue } from "./pipeline.ts";
import { bgrToPngDataUrl } from "./png.ts";

// Each request remains pending until the test releases it. No gateway, timers
// or camera are needed to force particular interleavings.
function fixture(host = "localhost") {
  const names = new NameBook();
  const updates: string[] = [];
  const logs: string[] = [];
  const calls: Array<{
    text: string;
    initial?: boolean;
    signal: AbortSignal;
    png: string;
    known: string[];
    result: PromiseWithResolvers<NameReading>;
  }> = [];
  const queue = new NameTranslationQueue(
    {
      url: `http://${host}:1234/v1/chat/completions`,
      model: "vision",
      allowRemote: true,
    },
    names,
    ({ victim }) => updates.push(victim),
    (line) => logs.push(line),
    (png, opts, text, known) => {
      opts.onRequestStart?.();
      const result = Promise.withResolvers<NameReading>();
      calls.push({
        png,
        text: text!,
        initial: opts.initialRequest,
        known: known!,
        signal: opts.signal!,
        result,
      });
      return result.promise;
    },
  );
  function enqueue(text: string, confidence = 0.9, color = 0) {
    const { id } = names.observe(text, confidence, 0);
    queue.enqueue(
      id,
      new Crop(new Uint8Array(12).fill(color), 2, 2),
      text,
      confidence,
    );
    return id;
  }
  async function finish(i: number, override: Partial<NameReading> = {}) {
    calls[i].result.resolve({
      name: calls[i].text,
      meaning: "译名",
      verb: "kill",
      ...override,
    });
    await setImmediate();
  }
  return { queue, names, calls, updates, logs, enqueue, finish };
}

Deno.test("local translation serializes and reuses confirmed exact readings only", async () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const { queue, names, calls, updates, enqueue, finish } = fixture(host);
    const id = enqueue("きつねだ");
    enqueue("きつねだ");
    enqueue("うさぎ", 0.6, 1);
    enqueue("うさぎ", 0.9, 2);
    enqueue("うさぎ", 0.7, 3);
    assertEquals(calls.length, 1);
    await finish(0);
    assertEquals(calls[0].initial, true);
    assertEquals(calls[1].initial, false);
    assertEquals(calls[1].text, "うさぎ");
    assertEquals(calls[1].known, ["きつねだ"]);
    assertEquals(
      calls[1].png,
      bgrToPngDataUrl(new Uint8Array(12).fill(2), 2, 2, 3),
    );
    await finish(1);
    assertEquals(queue.status, "ok");
    assertEquals(updates, ["きつねだ", "うさぎ"]);
    assertEquals(names.get(id)?.meaning, "译名");
    enqueue("きつねだ");
    assertEquals(calls.length, 2);
    enqueue("きつねだ", 0.99);
    assertEquals(calls.length, 3);
    await finish(2);
    assertEquals(enqueue("きつねた"), id);
    assertEquals(calls[3].text, "きつねた");
    await finish(3);
  }
});

Deno.test("remote translations allow two different identities, never two for one ID", async () => {
  const { calls, enqueue, finish } = fixture("localhost.example.org");
  enqueue("A");
  enqueue("A", 0.99);
  enqueue("B");
  enqueue("C");
  assertEquals(calls.map((c) => c.text), ["A", "B"]);
  await finish(1);
  assertEquals(calls.map((c) => c.text), ["A", "B", "C"]);
  await finish(0);
  assertEquals(calls[3].text, "A");
  await finish(2);
  await finish(3);
});

Deno.test("translation retries failures and ambiguous verb readings without logging private data", async () => {
  const { queue, calls, names, logs, enqueue, finish } = fixture();
  const id = enqueue("private-name");
  calls[0].result.reject(new Error("private-response"));
  await setImmediate();
  assertEquals(queue.status, "unavailable");
  assertEquals(names.get(id)?.meaning, null);
  enqueue("private-name");
  await finish(1, { verb: "unknown" });
  enqueue("private-name");
  await finish(2);
  assertEquals(queue.status, "ok");
  assertEquals(
    logs.filter((line) =>
      /^llm timing: queue_ms=\d+ request_ms=\d+ pending=0 in_flight=1$/.test(
        line,
      )
    ).length,
    3,
  );
  assert(!logs.join("").includes("private"));
});

Deno.test("a new match drops waiting jobs and ignores late successes and errors for recycled IDs", async () => {
  for (const fail of [true, false]) {
    const { queue, names, calls, updates, logs, enqueue, finish } = fixture();
    const id = enqueue("A");
    enqueue("B");
    names.reset();
    queue.reset();
    assert(calls[0].signal.aborted);
    assertEquals(enqueue("C"), id);
    assertEquals(calls.length, 1);
    if (fail) {
      calls[0].result.reject(new Error("cancelled"));
      await setImmediate();
    } else {
      await finish(0);
    }
    assertEquals(calls[1].initial, false);
    assertEquals(calls[1].text, "C");
    assertEquals(calls[1].known, []);
    assert(!calls[1].signal.aborted);
    assertEquals(queue.status, "waiting");
    assertEquals(logs, []);
    assertEquals(updates, []);
    await finish(1);
    assertEquals(updates, ["C"]);
  }
});

Deno.test("translation bounds pending rows and retains OCR for skipped names", async () => {
  const { names, calls, enqueue, finish } = fixture();
  const ids = [..."ABCDEFGHIJK"].map((name) => enqueue(name));
  assertEquals(calls.length, 1);
  for (let i = 0; i < 9; i++) await finish(i);
  assertEquals(calls.map((c) => c.text).join(""), "ADEFGHIJK");
  assertEquals(names.get(ids[1]), { name: "B", meaning: null });
  assertEquals(names.get(ids[2]), { name: "C", meaning: null });
});

Deno.test("a busy local model records queue wait without posting, then retries using the actual HTTP client", async () => {
  const names = new NameBook();
  const { id } = names.observe("MINT", 1, 0);
  const card = new Crop(new Uint8Array(12), 2, 2);
  let requests = 0;
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (request) => {
    requests++;
    const { messages } = await request.json();
    const image = messages[0].content[1].image_url.url;
    if (image !== bgrToPngDataUrl(card.data, 2, 2, 3)) {
      return new Response(null, { status: 400 });
    }
    const content = JSON.stringify({
      name: "MINT",
      meaning: "薄荷",
      verb: "kill",
    });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const localLock = await Deno.makeTempFile();
  const timings: string[] = [];
  let settled = Promise.withResolvers<void>();
  const queue = new NameTranslationQueue(
    {
      url: `http://127.0.0.1:${server.addr.port}/v1/chat/completions`,
      model: "local-vision",
      timeoutMs: 500,
      localLock,
    },
    names,
    undefined,
    (line) => {
      if (line.startsWith("llm timing: ")) {
        timings.push(line);
        settled.resolve();
      }
    },
  );
  try {
    {
      using holder = await Deno.open(localLock, { write: true });
      assert(await holder.tryLock(true));
      queue.enqueue(id, card, "MINT", 1);
      await settled.promise;
      assertEquals(requests, 0);
      assertEquals(queue.status, "busy");
      assert(/^llm timing: queue_ms=[1-9]\d* request_ms=0 /.test(timings[0]));
    }
    settled = Promise.withResolvers<void>();
    queue.enqueue(id, card, "MINT", 1);
    await settled.promise;
    assertEquals(requests, 1);
    assertEquals(queue.status, "ok");
    assertEquals(names.get(id), { name: "MINT", meaning: "薄荷" });
  } finally {
    queue.reset();
    await server.shutdown();
    await Deno.remove(localLock);
  }
});
