/**
 * Minimal receiver for s3si anonymized share samples.
 *
 *   deno run -A share-receiver/server.ts --port 8788 --dir ./data/share
 *   # optional shared secret, also accepted as ?token=… in the client URL
 *   SHARE_TOKEN=long-random-string deno run -A share-receiver/server.ts
 *
 * Contract: `POST` one JSON sample, 2xx means stored or already stored, and
 * `sample_id` is the idempotency key. Samples are appended to
 * `<dir>/samples.jsonl`; nothing is exposed for reading over HTTP, so the file
 * is the only export channel.
 */

import { MAX_SAMPLE_BYTES, SampleStore, validateSample } from "./store.ts";

type Args = { host: string; port: number; dir: string; token: string };

function parseArgs(argv: string[]): Args {
  const args: Args = {
    host: "127.0.0.1",
    port: 8788,
    dir: "./data/share",
    token: Deno.env.get("SHARE_TOKEN")?.trim() ?? "",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    switch (key) {
      case "--host":
        args.host = value;
        i++;
        break;
      case "--port":
        args.port = Number(value);
        i++;
        break;
      case "--dir":
        args.dir = value;
        i++;
        break;
      case "--token":
        args.token = value;
        i++;
        break;
      case "--help":
      case "-h":
        console.log(
          "deno run -A share-receiver/server.ts " +
            "[--host 127.0.0.1] [--port 8788] [--dir ./data/share] " +
            "[--token secret] (or SHARE_TOKEN)",
        );
        Deno.exit(0);
    }
  }
  if (!Number.isInteger(args.port) || args.port <= 0 || args.port > 65535) {
    throw new Error(`invalid --port ${args.port}`);
  }
  return args;
}

const args = parseArgs(Deno.args);
const store = await SampleStore.open(args.dir);

function authorized(request: Request): boolean {
  if (!args.token) return true;
  const header = request.headers.get("authorization") ?? "";
  if (header === `Bearer ${args.token}`) return true;
  const query = new URL(request.url).searchParams.get("token") ?? "";
  return query === args.token;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readBody(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_SAMPLE_BYTES) {
      await reader.cancel();
      throw new RangeError("sample too large");
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

Deno.serve(
  {
    hostname: args.host,
    port: args.port,
    onListen: ({ hostname, port }) => {
      console.log(`share receiver: http://${hostname}:${port}/`);
      console.log(`samples:        ${store.file()}`);
      console.log(
        args.token
          ? "auth:           Bearer token / ?token= required"
          : "auth:           open (set SHARE_TOKEN before exposing this)",
      );
    },
  },
  async (request) => {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/healthz") {
      return json({ ok: true, samples: store.size });
    }
    if (url.pathname !== "/" && url.pathname !== "/ingest") {
      return json({ error: "not found" }, 404);
    }
    if (request.method !== "POST") {
      return json({ error: "use POST" }, 405);
    }
    if (!authorized(request)) {
      return json({ error: "unauthorized" }, 401);
    }

    let body: string;
    try {
      body = await readBody(request);
    } catch (error) {
      return json(
        {
          error: error instanceof RangeError
            ? "sample too large"
            : String(error),
        },
        error instanceof RangeError ? 413 : 400,
      );
    }
    if (body.length > MAX_SAMPLE_BYTES) {
      return json({ error: "sample too large" }, 413);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    const result = validateSample(parsed);
    if (!result.ok) {
      return json({ error: result.error }, 400);
    }
    try {
      const stored = await store.add(result.sample, new Date());
      return json(
        {
          status: stored ? "stored" : "duplicate",
          sample_id: result.sample.sample_id,
          samples: store.size,
        },
        stored ? 202 : 200,
      );
    } catch (error) {
      console.error("store failed:", error);
      return json({ error: "storage failed" }, 500);
    }
  },
);
