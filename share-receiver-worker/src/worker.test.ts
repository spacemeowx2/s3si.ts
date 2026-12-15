import { assert, assertEquals } from "../../dev_deps.ts";
import { handleRequest } from "./index.ts";
import { type Env, MAX_BODY_BYTES } from "./types.ts";

class FakeBucket {
  objects = new Map<string, string>();

  head(key: string): Promise<unknown | null> {
    return Promise.resolve(this.objects.has(key) ? { key } : null);
  }

  put(key: string, value: string): Promise<unknown> {
    this.objects.set(key, value);
    return Promise.resolve({ key });
  }
}

function setup(token = ""): { env: Env; bucket: FakeBucket } {
  const bucket = new FakeBucket();
  return { env: { BUCKET: bucket, SHARE_TOKEN: token }, bucket };
}

function telemetry(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sample_id: "sample-12345678",
    kind: "accuracy",
    created_at: "2026-12-10T12:34:56.000Z",
    app: { version: "0.9.0", platform: "darwin" },
    match: {
      started_at: "2026-12-10T12:30:00.000Z",
      ended_at: "2026-12-10T12:34:00.000Z",
      mode: "BANKARA",
      rule: "AREA",
      stage: "MakoMart",
      weapon: "Splattershot",
      result: "WIN",
      duration_s: 240,
      recognized: { kills: 4, deaths: 2, assists: 1, specials: 2 },
      truth: { kills: 5, deaths: 2, assists: 1, specials: 2 },
      diff: { kills: -1, deaths: 0, assists: 0, specials: 0 },
      events: [{ t: 42.5, kind: "kill", kills: 2, deaths: 0, assists: 0 }],
    },
    settings: { lang: "zh-CN", resolution: "1920x1080" },
    ...extra,
  };
}

function feedback(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const { kind: _kind, ...rest } = telemetry();
  return {
    ...rest,
    reasons: ["missed_kill"],
    note: "The third splat was missed.",
    vod_url: "https://youtu.be/dQw4w9WgXcQ",
    vod_timestamp: "12:34",
    ...extra,
  };
}

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(`https://receiver.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

Deno.test("healthz reports the service without touching R2", async () => {
  const { env } = setup();
  const res = await handleRequest(
    new Request("https://receiver.test/healthz"),
    env,
  );
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.ok, true);
  assertEquals(body.service, "s3si-share-receiver");
});

Deno.test("telemetry is stored once under a dated sample key", async () => {
  const { env, bucket } = setup();
  const res = await handleRequest(post("/v1/telemetry", telemetry()), env);
  assertEquals(res.status, 200);
  assertEquals((await res.json()).status, "stored");
  const key = "telemetry/2026-12-10/sample-12345678.json";
  assert(bucket.objects.has(key));
  const stored = JSON.parse(bucket.objects.get(key)!);
  assertEquals(stored.sample_id, "sample-12345678");

  const again = await handleRequest(post("/v1/telemetry", telemetry()), env);
  assertEquals(again.status, 200);
  assertEquals((await again.json()).status, "duplicate");
  assertEquals(bucket.objects.size, 1);
});

Deno.test("feedback with a VOD goes to feedback-vod, otherwise feedback", async () => {
  const { env, bucket } = setup();
  await handleRequest(post("/v1/feedback", feedback()), env);
  assert(bucket.objects.has("feedback-vod/2026-12-10/sample-12345678.json"));

  const plain = feedback({
    sample_id: "sample-87654321",
    vod_url: "",
    vod_timestamp: "",
  });
  await handleRequest(post("/v1/feedback", plain), env);
  assert(bucket.objects.has("feedback/2026-12-10/sample-87654321.json"));
});

Deno.test("a later VOD upgrade is stored and stays idempotent", async () => {
  const { env, bucket } = setup();
  const plain = feedback({ vod_url: "", vod_timestamp: "" });
  const first = await handleRequest(post("/v1/feedback", plain), env);
  assertEquals((await first.json()).status, "stored");
  assert(bucket.objects.has("feedback/2026-12-10/sample-12345678.json"));

  // The user uploads the recording and adds the link to the same sample.
  const upgrade = await handleRequest(post("/v1/feedback", feedback()), env);
  assertEquals(upgrade.status, 200);
  assertEquals((await upgrade.json()).status, "stored");
  assert(bucket.objects.has("feedback-vod/2026-12-10/sample-12345678.json"));
  // The older no-VOD object is kept rather than rewritten.
  assert(bucket.objects.has("feedback/2026-12-10/sample-12345678.json"));

  const repeat = await handleRequest(post("/v1/feedback", feedback()), env);
  assertEquals((await repeat.json()).status, "duplicate");

  // A later retry without a VOD must not overwrite the richer object.
  const downgrade = await handleRequest(post("/v1/feedback", plain), env);
  assertEquals((await downgrade.json()).status, "duplicate");
  assert(bucket.objects.has("feedback-vod/2026-12-10/sample-12345678.json"));
  assertEquals(bucket.objects.size, 2);
});

Deno.test("player names and unknown fields are rejected", async () => {
  const { env, bucket } = setup();
  const named = telemetry();
  (named.match as Record<string, unknown>).name = "Player";
  let res = await handleRequest(post("/v1/telemetry", named), env);
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error.code, "forbidden_field");

  res = await handleRequest(
    post("/v1/telemetry", telemetry({ extra: true })),
    env,
  );
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error.code, "unknown_field");
  assertEquals(bucket.objects.size, 0);
});

Deno.test("invalid sample ids, VOD hosts and timestamps are rejected", async () => {
  const { env } = setup();
  let res = await handleRequest(
    post("/v1/telemetry", telemetry({ sample_id: "../x" })),
    env,
  );
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error.code, "invalid_sample_id");

  res = await handleRequest(
    post("/v1/feedback", feedback({ vod_url: "https://evil.test/x" })),
    env,
  );
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error.code, "unsupported_vod_host");

  res = await handleRequest(
    post("/v1/feedback", feedback({ vod_timestamp: "12:99" })),
    env,
  );
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error.code, "invalid_vod_timestamp");
});

Deno.test("oversized bodies and wrong media types are rejected", async () => {
  const { env } = setup();
  const big = telemetry({ note: "x".repeat(MAX_BODY_BYTES + 1) });
  const res = await handleRequest(post("/v1/feedback", big), env);
  assertEquals(res.status, 413);

  const wrong = new Request("https://receiver.test/v1/telemetry", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "{}",
  });
  assertEquals((await handleRequest(wrong, env)).status, 415);
});

Deno.test("optional token is enforced when configured", async () => {
  const { env } = setup("test-token-123");
  assertEquals(
    (await handleRequest(post("/v1/telemetry", telemetry()), env)).status,
    401,
  );
  const ok = await handleRequest(
    post("/v1/telemetry", telemetry(), { "x-share-token": "test-token-123" }),
    env,
  );
  assertEquals(ok.status, 200);
});

Deno.test("routing rejects unknown paths and wrong methods", async () => {
  const { env } = setup();
  assertEquals(
    (await handleRequest(new Request("https://receiver.test/nope"), env))
      .status,
    404,
  );
  assertEquals(
    (await handleRequest(
      new Request("https://receiver.test/v1/telemetry"),
      env,
    )).status,
    405,
  );
  const options = await handleRequest(
    new Request("https://receiver.test/v1/feedback", { method: "OPTIONS" }),
    env,
  );
  assertEquals(options.status, 204);
  assertEquals(options.headers.get("access-control-allow-origin"), "*");
});

function supportLogs(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    report_id: "report-12345678",
    kind: "logs",
    created_at: "2026-12-10T12:34:56.000Z",
    note: "启动时报 Could not find video device with name [obs]",
    app: { version: "0.10.1", platform: "windows" },
    runtime: {
      shell: "0.10.1",
      deno: "2.5.0",
      ffmpeg: "n7.1",
      os: "Windows 11",
      arch: "amd64",
    },
    settings: {
      source_kind: "live",
      source: "obs",
      fps: 30,
      port: 8765,
      auto_layout: true,
      team: true,
      llm: false,
      offset_x: 0,
      offset_y: 0,
      models_ready: true,
    },
    logs: [
      { at: "2026-12-10T12:34:50Z", stream: "stderr", text: "[dshow] probing" },
      {
        at: "2026-12-10T12:34:51Z",
        stream: "stderr",
        text:
          "Could not find video device with name [obs] among source devices of type video.",
      },
    ],
    ...extra,
  };
}

Deno.test("logs are stored under a dated report key", async () => {
  const { env, bucket } = setup();
  const res = await handleRequest(post("/v1/logs", supportLogs()), env);
  assertEquals(res.status, 200);
  assertEquals((await res.json()).status, "stored");
  const key = "logs/2026-12-10/report-12345678.json";
  assert(bucket.objects.has(key));
  const stored = JSON.parse(bucket.objects.get(key)!);
  assertEquals(stored.logs.length, 2);
  assertEquals(stored.settings.source, "obs");

  const again = await handleRequest(post("/v1/logs", supportLogs()), env);
  assertEquals((await again.json()).status, "duplicate");
  assertEquals(bucket.objects.size, 1);
});

Deno.test("logs reject unknown fields, foreign ids and oversized lines", async () => {
  const { env, bucket } = setup();
  let res = await handleRequest(
    post("/v1/logs", supportLogs({ token: "secret" })),
    env,
  );
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error.code, "forbidden_field");

  res = await handleRequest(
    post("/v1/logs", supportLogs({ report_id: "../x" })),
    env,
  );
  assertEquals((await res.json()).error.code, "invalid_report_id");

  res = await handleRequest(
    post("/v1/logs", supportLogs({ kind: "accuracy" })),
    env,
  );
  assertEquals((await res.json()).error.code, "invalid_kind");

  res = await handleRequest(
    post(
      "/v1/logs",
      supportLogs({
        logs: [{ at: "", stream: "stderr", text: "x".repeat(2001) }],
      }),
    ),
    env,
  );
  assertEquals(res.status, 400);
  assertEquals((await res.json()).error.code, "too_long");
  assertEquals(bucket.objects.size, 0);
});
