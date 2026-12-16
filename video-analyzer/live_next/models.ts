/**
 * Release-backed model downloader for `video-analyzer/live_next/`.
 *
 * The deployed ONNX models (+ dict and the assist model's audit manifest) live
 * on GitHub Releases instead of git history so non-live users of `s3si.ts`
 * never download ~34 MB of binaries.
 * Running any live/eval entry point calls `ensureModels()`, which is a fast
 * `stat()` when the cached digest is known, re-hashes once when the manifest
 * changed, and downloads missing or damaged assets with SHA-256 verification.
 *
 * Override the download base URL with `S3SI_MODELS_BASE_URL` (for example a
 * local mirror or GitHub proxy).
 *
 *   deno run -A video-analyzer/live_next/models.ts [--force]
 */

import { dirname, join } from "node:path";

export const MODEL_RELEASE_TAG = "video-models-v3";
export const DEFAULT_MODELS_BASE_URL =
  `https://github.com/spacemeowx2/s3si.ts/releases/download/${MODEL_RELEASE_TAG}`;

export type ModelAsset = {
  /** Relative path under `video-analyzer/`. */
  relPath: string;
  /** File name attached to the GitHub Release. */
  asset: string;
  /** Exact byte size. */
  bytes: number;
  /** Lowercase hex SHA-256 digest. */
  sha256: string;
};

export const MODEL_MANIFEST: readonly ModelAsset[] = [
  {
    relPath: "detect/models/context_mnv3s_512.onnx",
    asset: "context_mnv3s_512.onnx",
    bytes: 7170643,
    sha256: "198fb372493c58d79c3a24b04084950dacd3c3910412525732ecafb218c8c713",
  },
  {
    relPath: "recognition/models/ch_PP-OCRv5_rec_mobile_infer.onnx",
    asset: "ch_PP-OCRv5_rec_mobile_infer.onnx",
    bytes: 16631306,
    sha256: "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5",
  },
  {
    relPath: "recognition/models/ppocrv5_dict.txt",
    asset: "ppocrv5_dict.txt",
    bytes: 74012,
    sha256: "d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b",
  },
  {
    relPath: "recognition/models/timer_digits.onnx",
    asset: "timer_digits.onnx",
    bytes: 3580,
    sha256: "ea535083792e26f360fffacac66cc15772b97bd6ec10e1d642fd838dcf853e69",
  },
  {
    relPath: "recognition/models/timer_digits.onnx.data",
    asset: "timer_digits.onnx.data",
    bytes: 1258176,
    sha256: "ae3799b585ab098a6d9a1b2e11142071131990b8d33aac707730a53df4c44718",
  },
  {
    relPath: "models_b4/icon3_v2.onnx",
    asset: "icon3_v2.onnx",
    bytes: 395104,
    sha256: "99793a129c45478077d94275d95eb68eb85ab65924ce6a3915d5e5cea11f31ec",
  },
  {
    relPath: "models_b4/maprow.onnx",
    asset: "maprow.onnx",
    bytes: 213032,
    sha256: "8f3fe16bfaaef9446c212726c9470873766a68f959b70a697918461a9119747e",
  },
  {
    relPath: "models_b4/assist-yolo.onnx",
    asset: "assist-yolo.onnx",
    bytes: 10722233,
    sha256: "05450f883c6cb138d8e43bb66e4cddd9c5fcbdfdb43e53fe5e133e21c0b35e1a",
  },
  {
    // `manifestPathForModel()` looks for `<model>.manifest.json` beside the
    // weights, so the cached name differs from the release asset name.
    relPath: "models_b4/assist-yolo.manifest.json",
    asset: "assist-yolo.onnx.manifest.json",
    bytes: 1073,
    sha256: "293e90106e814d7a4c2d1d5f5be247bcb08066a6c6599b5ef057da5aa5632e9d",
  },
];

const HERE = import.meta.dirname ?? ".";
export const DEFAULT_VIDEO_ANALYZER_ROOT = join(HERE, "..");

/**
 * Restart-fast cache of the digests that were actually hashed on disk.
 *
 * Byte length alone cannot tell two exports apart: the run7 context candidate
 * was 6 768 276 B, exactly the size of the shipped weights, so a size-only
 * cache check treated a new file as the cached one and kept the stale model
 * after a manifest bump. Recording the confirmed digest keeps a restart a pure
 * `stat()` while a manifest bump re-verifies exactly once, and repairs
 * truncated or corrupted files whose length still happens to match.
 */
const VERIFIED_INDEX_FILE = ".models-verified.json";

async function readVerifiedIndex(
  rootDir: string,
): Promise<Record<string, string>> {
  try {
    const raw = JSON.parse(
      await Deno.readTextFile(join(rootDir, VERIFIED_INDEX_FILE)),
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const index: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string") index[key] = value;
    }
    return index;
  } catch {
    // Missing, unreadable or corrupt: re-hash and rebuild it.
    return {};
  }
}

async function writeVerifiedIndex(
  rootDir: string,
  index: Record<string, string>,
  renameOpts?: RenameRetryOptions,
): Promise<void> {
  const dest = join(rootDir, VERIFIED_INDEX_FILE);
  const tmp = `${dest}.${crypto.randomUUID()}.part`;
  try {
    await Deno.writeTextFile(tmp, `${JSON.stringify(index, null, 2)}\n`);
    await renameWithRetry(tmp, dest, renameOpts);
  } catch {
    // A read-only install still works: it just re-hashes on every start.
    await Deno.remove(tmp).catch(() => undefined);
  }
}

export const DEFAULT_DOWNLOAD_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_RENAME_ATTEMPTS = 5;
export const DEFAULT_RENAME_BASE_DELAY_MS = 20;
export const DEFAULT_RENAME_MAX_DELAY_MS = 200;

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type RenameRetryOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
};

function isRetryableRenameError(error: unknown): boolean {
  if (error instanceof Deno.errors.PermissionDenied) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "EBUSY" || code === "EACCES" || code === "EPERM") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b(EBUSY|EACCES|Access is denied|being used by another process)\b/i
    .test(message);
}

/**
 * Windows-safe `Deno.rename` wrapper.
 *
 * Windows Defender or search indexers can briefly hold a handle on a freshly
 * written staging file, surfacing `PermissionDenied` / `EBUSY` / `EACCES` on
 * rename. Retrying with short exponential backoff (20–200 ms) avoids failing a
 * completed multi-megabyte model download.
 */
export async function renameWithRetry(
  oldPath: string,
  newPath: string,
  opts: RenameRetryOptions = {},
): Promise<void> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_RENAME_ATTEMPTS);
  const baseDelayMs = Math.max(
    0,
    opts.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS,
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    opts.maxDelayMs ?? DEFAULT_RENAME_MAX_DELAY_MS,
  );
  const renameFn = opts.rename ?? Deno.rename;
  const sleepFn = opts.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await renameFn(oldPath, newPath);
      return;
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isRetryableRenameError(error)) {
        throw error;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await sleepFn(delay);
    }
  }
  throw lastError;
}

class DownloadError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "DownloadError";
    this.retryable = retryable;
  }
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

async function readChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  return await new Promise<ReadableStreamReadResult<Uint8Array>>(
    (resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    },
  );
}

async function arrayBufferWithSignal(
  response: Response,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    response.arrayBuffer().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Read an optional env var without requiring --allow-env (file runner). */
function env(name: string): string | undefined {
  try {
    return Deno.env.get(name)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** One download progress tick, emitted while a model is being fetched. */
export type ModelProgress = {
  /** 1-based position in the manifest. */
  index: number;
  /** Number of assets in this manifest. */
  count: number;
  relPath: string;
  asset: string;
  /** Bytes received for this asset so far. */
  received: number;
  /** Size of this asset. */
  bytes: number;
  /** Bytes received across the whole manifest (completed assets + this one). */
  done: number;
  /** Size of the whole manifest. */
  total: number;
};

export type EnsureModelsOptions = {
  /** Root `video-analyzer/` directory. Defaults to `..` relative to `live_next/`. */
  rootDir?: string;
  /** Base URL serving the release assets. Defaults to the pinned release tag. */
  baseUrl?: string;
  /** Subset or custom manifest (used in tests). */
  manifest?: readonly ModelAsset[];
  /** Re-download and verify even when files exist with matching size. */
  force?: boolean;
  /** Logger for download progress. Defaults to `console.error`. */
  log?: (line: string) => void;
  /** Receives throttled progress ticks while an asset downloads. */
  onProgress?: (progress: ModelProgress) => void;
  /** Maximum attempts per asset on transient network/HTTP errors (default 3). */
  maxDownloadAttempts?: number;
  /** Base exponential backoff delay in ms between download retries (default 1000). */
  retryBaseDelayMs?: number;
  /** Timeout in ms for response headers and between body chunks (default 30000). */
  idleTimeoutMs?: number;
  /** Override `fetch` (used in tests). */
  fetch?: typeof fetch;
  /** Override `Deno.rename` (used in tests). */
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  /** Override timer sleep (used in tests). */
  sleep?: (ms: number) => Promise<void>;
};

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function formatMb(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Ensures every model asset in `manifest` is present under `rootDir`.
 * Returns the list of assets that were downloaded on this call.
 */
export async function ensureModels(
  opts: EnsureModelsOptions = {},
): Promise<string[]> {
  const rootDir = opts.rootDir ?? DEFAULT_VIDEO_ANALYZER_ROOT;
  const rawBase = opts.baseUrl ?? env("S3SI_MODELS_BASE_URL") ??
    DEFAULT_MODELS_BASE_URL;
  const baseUrl = rawBase.replace(/\/+$/, "");
  const manifest = opts.manifest ?? MODEL_MANIFEST;
  const log = opts.log ?? console.error;
  const downloaded: string[] = [];
  const totalBytes = manifest.reduce((sum, item) => sum + item.bytes, 0);
  let completedBytes = 0;
  const showProgress = env("S3SI_MODELS_PROGRESS") === "1";
  const maxDownloadAttempts = Math.max(
    1,
    opts.maxDownloadAttempts ?? DEFAULT_DOWNLOAD_ATTEMPTS,
  );
  const retryBaseDelayMs = Math.max(
    0,
    opts.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
  );
  const idleTimeoutMs = Math.max(
    1,
    opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  );
  const fetchFn = opts.fetch ?? fetch;
  const sleepFn = opts.sleep ?? defaultSleep;
  const renameOpts: RenameRetryOptions = {
    rename: opts.rename,
    sleep: opts.sleep,
  };
  const verified = await readVerifiedIndex(rootDir);
  let indexDirty = false;

  for (const [index, item] of manifest.entries()) {
    const dest = join(rootDir, item.relPath);
    if (!opts.force) {
      let sizeMatches = false;
      try {
        const stat = await Deno.stat(dest);
        sizeMatches = stat.isFile && stat.size === item.bytes;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      if (sizeMatches) {
        // Size is necessary but not sufficient: two exports of the same
        // network have identical length.  Trust the digest from a previous
        // run, otherwise hash once and remember it.
        if (verified[item.relPath] === item.sha256) {
          completedBytes += item.bytes;
          continue;
        }
        if (await sha256Hex(await Deno.readFile(dest)) === item.sha256) {
          verified[item.relPath] = item.sha256;
          indexDirty = true;
          completedBytes += item.bytes;
          continue;
        }
      }
    }

    const url = `${baseUrl}/${encodeURIComponent(item.asset)}`;
    log(`[models] downloading ${item.asset} (${formatMb(item.bytes)})...`);

    // Throttle progress ticks so a fast download does not flood the log the
    // GUI parses, but always emit the final byte count for this asset.
    let lastTick = 0;
    const emit = (received: number) => {
      const now = performance.now();
      if (received < item.bytes && now - lastTick < 250) return;
      lastTick = now;
      const progress: ModelProgress = {
        index: index + 1,
        count: manifest.length,
        relPath: item.relPath,
        asset: item.asset,
        received,
        bytes: item.bytes,
        done: completedBytes + received,
        total: totalBytes,
      };
      opts.onProgress?.(progress);
      if (showProgress) log(`[models] progress ${JSON.stringify(progress)}`);
    };

    let bytes: Uint8Array | null = null;
    for (let attempt = 1; attempt <= maxDownloadAttempts; attempt++) {
      const controller = new AbortController();
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const resetTimer = () => {
        if (timerId !== undefined) clearTimeout(timerId);
        timerId = setTimeout(() => {
          controller.abort(
            new Error(
              `Download stalled for ${item.asset} after ${idleTimeoutMs} ms`,
            ),
          );
        }, idleTimeoutMs);
      };
      const clearTimer = () => {
        if (timerId !== undefined) {
          clearTimeout(timerId);
          timerId = undefined;
        }
      };

      try {
        resetTimer();
        const response = await fetchFn(url, { signal: controller.signal });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new DownloadError(
            `Failed to download ${item.asset} from ${url}: HTTP ${response.status}`,
            isRetryableHttpStatus(response.status),
          );
        }

        let attemptBytes: Uint8Array;
        const body = response.body;
        if (body) {
          const reader = body.getReader();
          const buffer = new Uint8Array(item.bytes);
          let offset = 0;
          try {
            while (true) {
              resetTimer();
              const { done, value } = await readChunkWithSignal(
                reader,
                controller.signal,
              );
              if (done) break;
              if (offset + value.byteLength > item.bytes) {
                throw new DownloadError(
                  `Size mismatch for ${item.asset}: received more than ${item.bytes} B`,
                  false,
                );
              }
              buffer.set(value, offset);
              offset += value.byteLength;
              emit(offset);
            }
          } catch (error) {
            await reader.cancel().catch(() => undefined);
            throw error;
          } finally {
            reader.releaseLock();
          }
          attemptBytes = buffer.subarray(0, offset);
        } else {
          resetTimer();
          attemptBytes = new Uint8Array(
            await arrayBufferWithSignal(response, controller.signal),
          );
          emit(item.bytes);
        }

        if (attemptBytes.byteLength !== item.bytes) {
          throw new DownloadError(
            `Size mismatch for ${item.asset}: expected ${item.bytes} B, got ${attemptBytes.byteLength} B`,
            attemptBytes.byteLength < item.bytes,
          );
        }
        const actualHash = await sha256Hex(attemptBytes);
        if (actualHash !== item.sha256) {
          throw new DownloadError(
            `SHA-256 mismatch for ${item.asset}: expected ${item.sha256}, got ${actualHash}`,
            false,
          );
        }
        bytes = attemptBytes;
        break;
      } catch (error) {
        const retryable = error instanceof DownloadError
          ? error.retryable
          : true;
        if (!retryable || attempt >= maxDownloadAttempts) {
          throw error;
        }
        const delay = retryBaseDelayMs * 2 ** (attempt - 1);
        const detail = error instanceof Error ? error.message : String(error);
        log(
          `[models] download attempt ${attempt}/${maxDownloadAttempts} failed for ${item.asset} (${detail}); retrying in ${delay} ms...`,
        );
        lastTick = 0;
        await sleepFn(delay);
      } finally {
        clearTimer();
      }
    }

    if (!bytes) {
      throw new Error(`Failed to download ${item.asset} from ${url}`);
    }

    await Deno.mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.${crypto.randomUUID()}.part`;
    try {
      await Deno.writeFile(tmp, bytes);
      await renameWithRetry(tmp, dest, renameOpts);
    } catch (error) {
      await Deno.remove(tmp).catch(() => undefined);
      throw error;
    }
    completedBytes += item.bytes;
    downloaded.push(item.relPath);
    verified[item.relPath] = item.sha256;
    indexDirty = true;
  }

  if (indexDirty) await writeVerifiedIndex(rootDir, verified, renameOpts);

  if (downloaded.length > 0) {
    log(`[models] ready (${downloaded.length} file(s) downloaded)`);
  }
  return downloaded;
}

if (import.meta.main) {
  if (Deno.args.includes("--help") || Deno.args.includes("-h")) {
    console.log(
      "deno run --no-config --no-npm -A video-analyzer/live_next/models.ts [--force] [--check]",
    );
    Deno.exit(0);
  }
  if (Deno.args.includes("--check")) {
    const rootDir = DEFAULT_VIDEO_ANALYZER_ROOT;
    const verified = await readVerifiedIndex(rootDir);
    let missing = 0;
    for (const item of MODEL_MANIFEST) {
      const dest = join(rootDir, item.relPath);
      try {
        const stat = await Deno.stat(dest);
        if (!stat.isFile || stat.size !== item.bytes) {
          missing++;
          continue;
        }
        if (
          verified[item.relPath] !== item.sha256 &&
          await sha256Hex(await Deno.readFile(dest)) !== item.sha256
        ) {
          missing++;
        }
      } catch {
        missing++;
      }
    }
    console.log(
      missing === 0
        ? `[models] all ${MODEL_MANIFEST.length} model assets verified`
        : `[models] ${missing}/${MODEL_MANIFEST.length} model asset(s) missing or unverified`,
    );
    Deno.exit(0);
  }
  const force = Deno.args.includes("--force");
  const downloaded = await ensureModels({ force });
  if (downloaded.length === 0) {
    console.log(
      `[models] all ${MODEL_MANIFEST.length} model assets already cached`,
    );
  }
}
