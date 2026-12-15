/**
 * s3si share receiver — Cloudflare Worker + R2.
 *
 * Two write-only endpoints keep the free tier sufficient:
 *   POST /v1/telemetry  anonymous recognition-vs-SplatNet accuracy samples
 *   POST /v1/feedback   user-clicked corrections, optionally with a VOD link
 *   POST /v1/logs       user-uploaded recent app logs for support
 *
 * Objects are content-addressed by `sample_id` (or `report_id` for logs) and
 * partitioned by day, so a retry is a cheap `200 duplicate` instead of a
 * second object:
 *   telemetry/YYYY-MM-DD/<sample_id>.json
 *   feedback/YYYY-MM-DD/<sample_id>.json
 *   feedback-vod/YYYY-MM-DD/<sample_id>.json
 *   logs/YYYY-MM-DD/<report_id>.json
 */

import type { Env, R2BucketLike } from "./types.ts";
import { MAX_BODY_BYTES } from "./types.ts";
import {
  validateFeedback,
  validateLogs,
  validateTelemetry,
} from "./validate.ts";

const SERVICE = "s3si-share-receiver";
const VERSION = "1.0.0";
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-share-token",
  "access-control-max-age": "86400",
};

function respond(
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...CORS_HEADERS, ...extra },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return respond(status, { ok: false, error: { code, message } });
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function authorized(request: Request, env: Env): boolean {
  const expected = (env.SHARE_TOKEN ?? "").trim();
  if (!expected) return true;
  const provided = (request.headers.get("x-share-token") ?? "").trim();
  return provided !== "" && constantTimeEqual(provided, expected);
}

function dayOf(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

async function writeOnce(
  bucket: R2BucketLike,
  key: string,
  body: string,
  alternateKeys: string[] = [],
): Promise<{ duplicate: boolean }> {
  // Callers choose which partitions form the idempotency set. A feedback
  // upgrade (no VOD -> VOD) deliberately does not include the old feedback/
  // object, so the richer report can be stored; a downgrade does include both
  // and therefore stays a duplicate instead of rewriting history.
  for (const candidate of [key, ...alternateKeys]) {
    if (await bucket.head(candidate)) return { duplicate: true };
  }
  await bucket.put(key, body, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  return { duplicate: false };
}

async function readJSON(request: Request): Promise<
  | { ok: true; value: unknown }
  | { ok: false; response: Response }
> {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!type.startsWith("application/json")) {
    return {
      ok: false,
      response: errorResponse(
        415,
        "unsupported_media_type",
        "Content-Type must be application/json",
      ),
    };
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: errorResponse(
        413,
        "payload_too_large",
        "Request body exceeds 1 MB",
      ),
    };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: errorResponse(
        413,
        "payload_too_large",
        "Request body exceeds 1 MB",
      ),
    };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: errorResponse(
        400,
        "invalid_json",
        "Request body is not valid JSON",
      ),
    };
  }
}

export async function handleRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (url.pathname === "/healthz") {
    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "Use GET /healthz");
    }
    return respond(200, { ok: true, service: SERVICE, version: VERSION });
  }

  if (
    url.pathname !== "/v1/telemetry" &&
    url.pathname !== "/v1/feedback" &&
    url.pathname !== "/v1/logs"
  ) {
    return errorResponse(404, "not_found", "Unknown route");
  }
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", `Use POST ${url.pathname}`);
  }
  if (!env.BUCKET) {
    return errorResponse(
      503,
      "storage_unavailable",
      "R2 binding BUCKET is not configured",
    );
  }
  if (!authorized(request, env)) {
    return errorResponse(
      401,
      "unauthorized",
      "Invalid or missing X-Share-Token",
    );
  }

  const parsed = await readJSON(request);
  if (!parsed.ok) return parsed.response;

  if (url.pathname === "/v1/telemetry") {
    const checked = validateTelemetry(parsed.value);
    if (!checked.ok) {
      return errorResponse(checked.status, checked.code, checked.message);
    }
    const payload = checked.value;
    const key = `telemetry/${
      dayOf(payload.created_at)
    }/${payload.sample_id}.json`;
    const result = await writeOnce(env.BUCKET, key, JSON.stringify(payload));
    return respond(200, {
      ok: true,
      status: result.duplicate ? "duplicate" : "stored",
      key,
    });
  }

  if (url.pathname === "/v1/logs") {
    const checked = validateLogs(parsed.value);
    if (!checked.ok) {
      return errorResponse(checked.status, checked.code, checked.message);
    }
    const payload = checked.value;
    const key = `logs/${dayOf(payload.created_at)}/${payload.report_id}.json`;
    const result = await writeOnce(env.BUCKET, key, JSON.stringify(payload));
    return respond(200, {
      ok: true,
      status: result.duplicate ? "duplicate" : "stored",
      key,
    });
  }

  const checked = validateFeedback(parsed.value);
  if (!checked.ok) {
    return errorResponse(checked.status, checked.code, checked.message);
  }
  const payload = checked.value;
  const day = dayOf(payload.created_at);
  const base = `${day}/${payload.sample_id}.json`;
  const hasVod = payload.vod_url !== "";
  const key = `${hasVod ? "feedback-vod" : "feedback"}/${base}`;
  // With a VOD, only the VOD partition is checked: this allows a user who
  // first reported without a link to add it later. Without a VOD, both
  // partitions are checked so a retry cannot overwrite the richer object.
  const alternateKeys = hasVod ? [] : [`feedback-vod/${base}`];
  const result = await writeOnce(
    env.BUCKET,
    key,
    JSON.stringify(payload),
    alternateKeys,
  );
  return respond(200, {
    ok: true,
    status: result.duplicate ? "duplicate" : "stored",
    key,
  });
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
