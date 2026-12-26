/** The external corpus is private. Only byte fingerprints and roles live here. */
import { createHash } from "node:crypto";
import suite from "./release_suite.json" with { type: "json" };

export type Role = "full" | "partial" | "validation";
export type Totals = {
  kills: number | null;
  assists: number | null;
  deaths: number | null;
};
export const expected = {
  full: suite.full.length,
  partial: suite.partial.length,
  validation: suite.validation.length,
};
export const digest = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");
export const suiteDigest = digest(JSON.stringify(suite));

export function completeCounts(
  c: Totals | null,
): c is { kills: number; assists: number; deaths: number } {
  return c !== null &&
    [c.kills, c.assists, c.deaths].every((n) =>
      n !== null && Number.isSafeInteger(n) && n >= 0
    );
}
export type Run = Totals & { frames: number; sessions: number; ms: number };
export function scoreClip(
  role: Role,
  truth: Totals,
  head: Run,
  base: Run | null,
): string | null {
  if (
    !completeCounts(head) || head.sessions !== 1 ||
    !Number.isSafeInteger(head.frames) || head.frames <= 0 ||
    !Number.isFinite(head.ms) ||
    !(head.ms > 0)
  ) return "invalid candidate run";
  if (
    base &&
    (!completeCounts(base) || base.sessions !== 1 ||
      !Number.isFinite(base.ms) || !(base.ms > 0) ||
      base.frames !== head.frames)
  ) return "invalid baseline or frame mismatch";
  if (role !== "partial" && !completeCounts(truth)) {
    return "missing full-match labels";
  }
  const fields = ["kills", "assists", "deaths"] as const;
  if (role === "full") {
    return fields.every((k) => head[k] === truth[k])
      ? null
      : "full-match count mismatch";
  }
  if (!base || !completeCounts(base)) return "comparison needs baseline";
  if (role === "partial") {
    // There is no independent label for the unseen prefix. Keep this a
    // separate mid-match regression test; never count it as an exact match.
    return fields.every((k) => head[k] === base[k])
      ? null
      : "recorded segment changed";
  }
  return fields.every((k) =>
      Math.abs(head[k] - truth[k]!) <= Math.abs(base[k] - truth[k]!)
    )
    ? null
    : "validation error increased";
}

export async function identifyClip(
  media: string,
  truthBytes: Uint8Array,
  meta: Record<string, unknown>,
) {
  const key = digest(truthBytes);
  const role = (Object.keys(expected) as Role[]).find((r) =>
    suite[r].some((e) => e.truth_sha256 === key)
  );
  if (!role) throw Error("Unrecognised release label");
  const ref = suite[role].find((e) => e.truth_sha256 === key)!;
  if (
    (meta.partial_recording === true) !== (role === "partial") ||
    ("offset_seconds" in ref &&
      meta.recording_offset_sec !== ref.offset_seconds)
  ) throw Error("Wrong clip role or offset");
  const file = await Deno.open(media, { read: true });
  try {
    const buf = new Uint8Array(1024 * 1024);
    let n = 0;
    while (n < buf.length) {
      const size = await file.read(buf.subarray(n));
      if (!size) break;
      n += size;
    }
    if (
      (await file.stat()).size !== ref.bytes ||
      digest(buf.subarray(0, n)) !== ref.head_1mb_sha256
    ) throw Error("Media and label do not match");
  } finally {
    file.close();
  }
  return { role, key, mode: ref.mode, language: ref.language };
}
