/**
 * Stat-cached, corruption-resilient reader for `overlay-layout.json`.
 *
 * OBS polls `GET /layout.json` every 1.5 s. Opening and reading the file on
 * every poll holds repeated NTFS handles on Windows and races with GUI writes
 * (`Access is denied` / half-written JSON). Checking `stat()` first avoids
 * opening the file whenever `mtimeMs` and `size` match the last good read, and
 * rejecting invalid JSON returns `null` so callers keep their in-memory layout
 * instead of resetting to defaults.
 */

import { type OverlayLayout, sanitizeOverlayLayout } from "./overlay-layout.ts";

export type LayoutFileStat = Pick<Deno.FileInfo, "isFile" | "mtime" | "size">;

export type LayoutFileCacheOptions = {
  stat?: (path: string) => Promise<LayoutFileStat>;
  readTextFile?: (path: string) => Promise<string>;
};

type CacheEntry = {
  mtimeMs: number;
  size: number;
  layout: OverlayLayout;
};

export class LayoutFileCache {
  #path: string;
  #stat: (path: string) => Promise<LayoutFileStat>;
  #readTextFile: (path: string) => Promise<string>;
  #entry: CacheEntry | null = null;

  constructor(path: string, opts: LayoutFileCacheOptions = {}) {
    this.#path = path;
    this.#stat = opts.stat ?? Deno.stat;
    this.#readTextFile = opts.readTextFile ?? Deno.readTextFile;
  }

  /**
   * Returns the cached layout when `mtimeMs` and `size` are unchanged, or
   * reads and validates the file when changed. Returns `null` on missing,
   * unreadable, or truncated/corrupt JSON so callers preserve in-memory state.
   */
  async read(): Promise<OverlayLayout | null> {
    let info: LayoutFileStat;
    try {
      info = await this.#stat(this.#path);
    } catch {
      return null;
    }
    if (!info.isFile) return null;

    const mtimeMs = info.mtime ? info.mtime.getTime() : null;
    if (
      this.#entry !== null &&
      mtimeMs !== null &&
      this.#entry.mtimeMs === mtimeMs &&
      this.#entry.size === info.size
    ) {
      return this.#entry.layout;
    }

    let raw: string;
    try {
      raw = await this.#readTextFile(this.#path);
    } catch {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const layout = sanitizeOverlayLayout(parsed);
    this.#entry = mtimeMs !== null
      ? { mtimeMs, size: info.size, layout }
      : null;
    return layout;
  }

  /**
   * Updates the cache entry after the server writes `layout` to disk so the
   * next poll hits the stat-only fast path. Falls back to invalidation if the
   * post-write `stat()` fails.
   */
  async refresh(layout: OverlayLayout): Promise<void> {
    try {
      const info = await this.#stat(this.#path);
      const mtimeMs = info.mtime ? info.mtime.getTime() : null;
      if (info.isFile && mtimeMs !== null) {
        this.#entry = { mtimeMs, size: info.size, layout };
        return;
      }
    } catch {
      // Fall through and clear so the next read reloads from disk.
    }
    this.#entry = null;
  }

  invalidate(): void {
    this.#entry = null;
  }
}
