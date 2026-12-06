/**
 * Release-backed model downloader for `video-analyzer/live_next/`.
 *
 * The 5 deployed ONNX models (+ dict) live on GitHub Releases instead of git
 * history so non-live users of `s3si.ts` never download ~24 MB of binaries.
 * Running any live/eval entry point calls `ensureModels()`, which is a fast
 * stat check when the files are already cached on disk and downloads missing
 * assets with SHA-256 verification otherwise.
 *
 * Override the download base URL with `S3SI_MODELS_BASE_URL` (for example a
 * local mirror or GitHub proxy).
 *
 *   deno run -A video-analyzer/live_next/models.ts [--force]
 */

import { dirname, join } from "node:path";

export const MODEL_RELEASE_TAG = "video-models-v1";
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
    bytes: 6768276,
    sha256: "764cba737fd453ffe132bd6e9fea9b8b0add4a5201f218eda66aa9404070e8ad",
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
];

const HERE = import.meta.dirname ?? ".";
export const DEFAULT_VIDEO_ANALYZER_ROOT = join(HERE, "..");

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
  /** Base URL serving the release assets. Defaults to GitHub Release `video-models-v1`. */
  baseUrl?: string;
  /** Subset or custom manifest (used in tests). */
  manifest?: readonly ModelAsset[];
  /** Re-download and verify even when files exist with matching size. */
  force?: boolean;
  /** Logger for download progress. Defaults to `console.error`. */
  log?: (line: string) => void;
  /** Receives throttled progress ticks while an asset downloads. */
  onProgress?: (progress: ModelProgress) => void;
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

  for (const [index, item] of manifest.entries()) {
    const dest = join(rootDir, item.relPath);
    if (!opts.force) {
      try {
        const stat = await Deno.stat(dest);
        if (stat.isFile && stat.size === item.bytes) {
          completedBytes += item.bytes;
          continue;
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }

    const url = `${baseUrl}/${encodeURIComponent(item.asset)}`;
    log(`[models] downloading ${item.asset} (${formatMb(item.bytes)})...`);
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(
        `Failed to download ${item.asset} from ${url}: HTTP ${response.status}`,
      );
    }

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

    let bytes: Uint8Array;
    const body = response.body;
    if (body) {
      const reader = body.getReader();
      const buffer = new Uint8Array(item.bytes);
      let offset = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (offset + value.byteLength > item.bytes) {
            throw new Error(
              `Size mismatch for ${item.asset}: received more than ${item.bytes} B`,
            );
          }
          buffer.set(value, offset);
          offset += value.byteLength;
          emit(offset);
        }
      } finally {
        reader.releaseLock();
      }
      bytes = buffer.subarray(0, offset);
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      emit(item.bytes);
    }

    if (bytes.byteLength !== item.bytes) {
      throw new Error(
        `Size mismatch for ${item.asset}: expected ${item.bytes} B, got ${bytes.byteLength} B`,
      );
    }
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== item.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${item.asset}: expected ${item.sha256}, got ${actualHash}`,
      );
    }

    await Deno.mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.${crypto.randomUUID()}.part`;
    try {
      await Deno.writeFile(tmp, bytes);
      await Deno.rename(tmp, dest);
    } catch (error) {
      await Deno.remove(tmp).catch(() => undefined);
      throw error;
    }
    completedBytes += item.bytes;
    downloaded.push(item.relPath);
  }

  if (downloaded.length > 0) {
    log(`[models] ready (${downloaded.length} file(s) downloaded)`);
  }
  return downloaded;
}

if (import.meta.main) {
  const force = Deno.args.includes("--force");
  const downloaded = await ensureModels({ force });
  if (downloaded.length === 0) {
    console.log(
      `[models] all ${MODEL_MANIFEST.length} model assets already cached`,
    );
  }
}
