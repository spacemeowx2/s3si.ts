/**
 * stat.ink fallback, read-only.
 *
 * stat.ink is the mirror most s3si users already populate, so when a battle is
 * missing from SplatNet (for example after the 50-battle history window
 * rolled over) the same results are usually still public there. Only the
 * public read endpoint is used: `GET /api/v2/battle?screen_name=...`.
 * No API key, no upload, no login.
 */

import { truthFromStatInk } from "./normalize.ts";
import type { TruthBattle } from "./types.ts";

export const STATINK_BATTLE_URL = "https://stat.ink/api/v2/battle";

export type FetchJson = (
  url: string,
  headers?: Record<string, string>,
) => Promise<unknown>;

const USER_AGENT =
  "s3si-groundtruth/0.1 (+https://github.com/spacemeowx2/s3si.ts)";

/** Default transport: a plain GET with a timeout, no credentials. */
export async function fetchJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
        ...headers,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`stat.ink responded ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchStatInkBattles(
  {
    screenName,
    limit = 5,
    fetch = fetchJson,
    endpoint = STATINK_BATTLE_URL,
    now = new Date(),
  }: {
    screenName: string;
    limit?: number;
    fetch?: FetchJson;
    endpoint?: string;
    now?: Date;
  },
): Promise<TruthBattle[]> {
  const name = screenName.trim().replace(/^@/, "");
  if (!name) throw new Error("stat.ink screen name is empty");

  const url = `${endpoint}?screen_name=${encodeURIComponent(name)}`;
  const payload = await fetch(url);
  const rows = Array.isArray(payload) ? payload : [];
  const truths: TruthBattle[] = [];
  for (const row of rows.slice(0, limit)) {
    try {
      truths.push(truthFromStatInk(row, now));
    } catch {
      // Ignore a row the mapper does not understand.
    }
  }
  return truths;
}
