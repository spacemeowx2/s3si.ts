import { base64 } from "../deps.ts";
import { assertEquals } from "../dev_deps.ts";
import { APIError } from "./APIError.ts";
import {
  gameId,
  isTransientNetworkError,
  retryTransient,
  s3sCoopGameId,
} from "./utils.ts";

const VS_ID =
  `VsHistoryDetail-asdf:asdf:20220101T012345_12345678-abcd-1234-5678-0123456789ab`;
const COOP_ID =
  `CoopHistoryDetail-u-asdf:20220101T012345_12345678-abcd-1234-5678-0123456789ab`;

Deno.test("gameId", async () => {
  assertEquals(
    await gameId(base64.encodeBase64(VS_ID)),
    "042bcac9-6b25-5d2e-a5ea-800939a6dea1",
  );

  assertEquals(
    await gameId(base64.encodeBase64(COOP_ID)),
    "58329d62-737d-5b43-ac22-e35e6e44b077",
  );
});

Deno.test("s3sCoopGameId", async () => {
  const S3S_COOP_UUID = "be4435b1-0ac5-577b-81bb-766585bec028";
  assertEquals(
    await s3sCoopGameId(base64.encodeBase64(COOP_ID)),
    S3S_COOP_UUID,
  );
});

Deno.test("isTransientNetworkError classifies failures", () => {
  assertEquals(
    isTransientNetworkError(new TypeError("connection reset")),
    true,
  );
  assertEquals(
    isTransientNetworkError(new DOMException("timeout", "TimeoutError")),
    true,
  );
  assertEquals(
    isTransientNetworkError(new DOMException("aborted", "AbortError")),
    true,
  );
  assertEquals(
    isTransientNetworkError(
      new APIError({ response: new Response(null, { status: 502 }) }),
    ),
    true,
  );
  assertEquals(
    isTransientNetworkError(
      new APIError({ response: new Response(null, { status: 429 }) }),
    ),
    true,
  );
  assertEquals(
    isTransientNetworkError(
      new APIError({ response: new Response(null, { status: 404 }) }),
    ),
    false,
  );
  assertEquals(
    isTransientNetworkError(
      new APIError({ response: new Response(null, { status: 401 }) }),
    ),
    false,
  );
  assertEquals(isTransientNetworkError(new Error("bad data")), false);
});

Deno.test("retryTransient retries transient errors then succeeds", async () => {
  let attempts = 0;
  const value = await retryTransient(() => {
    attempts += 1;
    if (attempts < 3) {
      return Promise.reject(new TypeError("connection reset"));
    }
    return Promise.resolve("ok");
  }, { retries: 2, baseDelayMs: 1 });

  assertEquals(value, "ok");
  assertEquals(attempts, 3);
});

Deno.test("retryTransient retries transient HTTP status", async () => {
  let attempts = 0;
  const value = await retryTransient(() => {
    attempts += 1;
    if (attempts === 1) {
      return Promise.reject(
        new APIError({ response: new Response(null, { status: 503 }) }),
      );
    }
    return Promise.resolve("ok");
  }, { retries: 2, baseDelayMs: 1 });

  assertEquals(value, "ok");
  assertEquals(attempts, 2);
});

Deno.test("retryTransient never retries client errors", async () => {
  const error = new APIError({
    response: new Response(null, { status: 401 }),
    message: "unauthorized",
  });
  let attempts = 0;
  let caught: unknown;

  try {
    await retryTransient(() => {
      attempts += 1;
      return Promise.reject(error);
    }, { retries: 2, baseDelayMs: 1 });
  } catch (err) {
    caught = err;
  }

  assertEquals(caught, error);
  assertEquals(attempts, 1);
});

Deno.test("retryTransient stops after the retry budget", async () => {
  let attempts = 0;
  let caught: unknown;

  try {
    await retryTransient(() => {
      attempts += 1;
      return Promise.reject(new TypeError("still down"));
    }, { retries: 2, baseDelayMs: 1 });
  } catch (err) {
    caught = err;
  }

  assertEquals(attempts, 3);
  assertEquals(caught instanceof TypeError, true);
});
