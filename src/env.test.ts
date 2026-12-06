import { assertEquals, fail } from "../dev_deps.ts";
import { DEFAULT_ENV } from "./env.ts";

type FetchCall = { input: RequestInfo | URL; init?: RequestInit };

function stubFetch(calls: FetchCall[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    calls.push({ input, init });
    return Promise.resolve(new Response("{}"));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

Deno.test(
  "DEFAULT_ENV.newFetcher attaches a default timeout signal",
  async () => {
    const calls: FetchCall[] = [];
    const restore = stubFetch(calls);
    try {
      const fetcher = DEFAULT_ENV.newFetcher();
      await fetcher.get({ url: "https://example.com/get" });
      await fetcher.post({ url: "https://example.com/post", body: "x" });

      assertEquals(calls.length, 2);
      for (const call of calls) {
        const signal = call.init?.signal;
        if (!(signal instanceof AbortSignal)) {
          fail("expected the default fetcher to attach an AbortSignal");
        }
        assertEquals(signal.aborted, false);
      }
    } finally {
      restore();
    }
  },
);

Deno.test(
  "DEFAULT_ENV.newFetcher respects an explicit caller signal",
  async () => {
    const calls: FetchCall[] = [];
    const restore = stubFetch(calls);
    try {
      const controller = new AbortController();
      const fetcher = DEFAULT_ENV.newFetcher();
      await fetcher.get({
        url: "https://example.com/get",
        signal: controller.signal,
      });
      await fetcher.post({
        url: "https://example.com/post",
        body: "x",
        signal: controller.signal,
      });

      assertEquals(calls.length, 2);
      for (const call of calls) {
        assertEquals(call.init?.signal, controller.signal);
      }
    } finally {
      restore();
    }
  },
);
