import { assertEquals } from "../dev_deps.ts";
import type { Fetcher } from "./env.ts";
import {
  fetchNsoAppVersion,
  lastNsoAppVersion,
  NXAPI_CONFIG_URL,
  pickNsoAppVersion,
} from "./nsoAppVersion.ts";
import { NSOAPP_VERSION } from "./constant.ts";

function stubFetcher(
  handler: (url: string) => Response | Promise<Response>,
): Fetcher {
  return {
    get: ({ url }) => Promise.resolve(handler(url)),
    post: () => Promise.reject(new Error("post must not be used")),
  };
}

function stubLogger(warnings: string[]) {
  return {
    debug: () => {},
    log: () => {},
    warn: (...args: unknown[]) => warnings.push(args.join(" ")),
    error: () => {},
  };
}

Deno.test("nso app version: uses the newest version nxapi supports on Android", () => {
  assertEquals(
    pickNsoAppVersion({
      versions: [
        // Newer, but only available for iOS: sending it with an Android
        // platform header would be rejected.
        { platform: "iOS", version: "3.7.0" },
        { platform: "Android", version: "3.5.0" },
        { platform: "Android", version: "3.6.0" },
      ],
      nso_version: "3.7.0",
    }),
    "3.6.0",
  );

  // Versions compare numerically, not lexicographically.
  assertEquals(
    pickNsoAppVersion({
      versions: [
        { platform: "Android", version: "3.9.0" },
        { platform: "Android", version: "3.10.0" },
      ],
    }),
    "3.10.0",
  );

  // Entries without a platform are accepted (imink-compatible configs).
  assertEquals(
    pickNsoAppVersion({ versions: [{ version: "3.4.1" }] }),
    "3.4.1",
  );
});

Deno.test("nso app version: falls back to nso_version and ignores junk", () => {
  assertEquals(pickNsoAppVersion({ nso_version: "3.6.0" }), "3.6.0");
  assertEquals(
    pickNsoAppVersion({ versions: [], nso_version: "3.6.0" }),
    "3.6.0",
  );
  assertEquals(
    pickNsoAppVersion({
      versions: [{ platform: "Android", version: "latest" }],
      nso_version: "not-a-version",
    }),
    undefined,
  );
  assertEquals(pickNsoAppVersion({}), undefined);
});

Deno.test("nso app version: reads the supported version from nxapi", async () => {
  let requested = "";
  const version = await fetchNsoAppVersion(
    stubFetcher((url) => {
      requested = url;
      return Response.json({
        versions: [{
          platform: "Android",
          name: "com.nintendo.znca",
          version: "3.9.1",
          build: 15000,
          worker_count: 2,
        }],
        nso_version: "3.10.0",
      });
    }),
    stubLogger([]),
  );

  assertEquals(requested, NXAPI_CONFIG_URL);
  assertEquals(version, "3.9.1");
  assertEquals(lastNsoAppVersion(), "3.9.1");
});

Deno.test("nso app version: warns and falls back when nxapi config fails", async () => {
  const warnings: string[] = [];
  const logger = stubLogger(warnings);

  const unavailable = await fetchNsoAppVersion(
    stubFetcher(() => new Response("down", { status: 503 })),
    logger,
  );
  assertEquals(unavailable, NSOAPP_VERSION);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0].includes("HTTP 503"), true);

  const invalid = await fetchNsoAppVersion(
    stubFetcher(() => new Response("not json")),
    logger,
  );
  assertEquals(invalid, NSOAPP_VERSION);
  assertEquals(warnings.length, 2);
  assertEquals(warnings[1].includes("invalid JSON"), true);

  const empty = await fetchNsoAppVersion(
    stubFetcher(() => Response.json({ versions: [] })),
    logger,
  );
  assertEquals(empty, NSOAPP_VERSION);
  assertEquals(warnings.length, 3);
  assertEquals(warnings[2].includes("no supported version"), true);
});
