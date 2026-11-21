import { NSOAPP_VERSION, USERAGENT } from "./constant.ts";
import type { Fetcher, Logger } from "./env.ts";

export const NXAPI_ZNCA_API_URL =
  "https://nxapi-znca-api.fancy.org.uk/api/znca";
export const NXAPI_CONFIG_URL = `${NXAPI_ZNCA_API_URL}/config`;

/**
 * The Nintendo Switch app platform s3si.ts impersonates. It is sent as
 * `X-znca-Platform` and must match the version selected from the config.
 */
export const NXAPI_PLATFORM = "Android";

export interface NxapiSupportedVersion {
  platform?: string;
  name?: string;
  version?: string;
  build?: number;
  worker_count?: number;
}

export interface NxapiConfig {
  versions?: NxapiSupportedVersion[];
  nso_version?: string;
}

const VERSION_RE = /^\d+(?:\.\d+){1,3}$/;

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/**
 * Pick the newest Nintendo Switch app version the nxapi service can sign
 * requests for on our platform.
 *
 * `nso_version` is the newest version the service supports overall, but a
 * version may only have workers for the other platform, so the per-platform
 * list takes precedence when it is present.
 */
export function pickNsoAppVersion(
  config: NxapiConfig,
  platform = NXAPI_PLATFORM,
): string | undefined {
  if (!config || typeof config !== "object") return undefined;

  const versions = Array.isArray(config.versions) ? config.versions : [];
  const supported = versions
    .filter((entry) =>
      entry && typeof entry.version === "string" &&
      VERSION_RE.test(entry.version) &&
      (!entry.platform || entry.platform === platform)
    )
    .map((entry) => entry.version as string)
    .sort(compareVersions);

  if (supported.length) return supported[supported.length - 1];

  if (
    typeof config.nso_version === "string" &&
    VERSION_RE.test(config.nso_version)
  ) {
    return config.nso_version;
  }

  return undefined;
}

let lastResolved: string | undefined;

/**
 * Nintendo Switch app version used by the most recent login, for export
 * metadata. Falls back to the constant when no login happened in this process.
 */
export function lastNsoAppVersion(): string {
  return lastResolved ?? NSOAPP_VERSION;
}

/**
 * Ask the nxapi service which Nintendo Switch app version it can generate
 * requests for. The version changes whenever Nintendo updates the app, so it
 * must not be pinned in code; `NSOAPP_VERSION` is only a fallback for when the
 * config cannot be read.
 */
export async function fetchNsoAppVersion(
  fetcher: Fetcher,
  logger: Logger,
): Promise<string> {
  try {
    const response = await fetcher.get({
      url: NXAPI_CONFIG_URL,
      headers: {
        "Accept": "application/json",
        "User-Agent": USERAGENT,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }

    let config: NxapiConfig;
    try {
      config = await response.json();
    } catch {
      throw new Error("invalid JSON");
    }

    const version = pickNsoAppVersion(config);
    if (!version) {
      throw new Error("no supported version in the response");
    }

    lastResolved = version;
    return version;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(
      `Could not read the Nintendo Switch app version supported by nxapi ` +
        `(${reason}); using ${NSOAPP_VERSION}.`,
    );
    return NSOAPP_VERSION;
  }
}
