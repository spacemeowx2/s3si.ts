/**
 * deno run --allow-read verify/support-followup.ts <case.json>
 *   [--claim verified|recovered --head <40-hex> --version <x.y.z>]
 * Reporting open work does not block a release. Only an explicit claim has
 * to pass. Use a single Windows installer for all checks in one record.
 * Checked-at timestamps are when the maintainer reviewed each source.
 */
import { parseArgs } from "node:util";

const checks = [
  "windowsCleanInstall",
  "windowsUpgrade",
  "obsBattleVisible",
  "concurrentReplayIsolated",
  "nextBattleRecorded",
  "translationAndFallback",
] as const;
type Release = { version: string; head: string };
type Report = { version: string; at: string };
export type Followup = {
  id: string;
  owner: string;
  commentsCheckedAt: string;
  feedbackCheckedAt: string;
  lastFailure: Report;
  changedAt: string | null;
  verification:
    | (Release & {
      at: string;
      checks: Partial<
        Record<typeof checks[number], "pass" | "fail" | "skipped" | "untested">
      >;
    })
    | null;
  playerConfirmation: Report | null;
};

function time(value: string): number {
  const ms = Date.parse(value);
  if (
    !Number.isFinite(ms) ||
    new Date(ms).toISOString().replace(".000Z", "Z") !== value
  ) {
    throw new Error("Use UTC timestamps like 2025-01-01T00:00:00Z");
  }
  return ms;
}

const versionPattern = /^\d+\.\d+\.\d+$/;

function release({ version, head }: Release) {
  if (
    typeof version !== "string" || !versionPattern.test(version) ||
    typeof head !== "string" || !/^[0-9a-f]{40}$/.test(head)
  ) {
    throw new Error("Expected a release version and a full commit SHA");
  }
}

export function assessFollowup(f: Followup, target?: Release) {
  if (
    !f.id?.trim() || !f.owner?.trim() ||
    !versionPattern.test(f.lastFailure.version) ||
    (f.playerConfirmation && !versionPattern.test(f.playerConfirmation.version))
  ) {
    throw new Error("Missing case ID, owner or version");
  }
  if (target) release(target);
  const failure = time(f.lastFailure.at);
  const changed = f.changedAt ? time(f.changedAt) : 0;
  const v = f.verification;
  const player = f.playerConfirmation;
  if (v) release(v);
  const checked = v ? time(v.at) : 0;
  const confirmed = player ? time(player.at) : 0;
  const reasons: string[] = [];
  const latest = Math.max(failure, changed, checked);
  if (time(f.commentsCheckedAt) < latest) reasons.push("review-comments");
  if (time(f.feedbackCheckedAt) < latest) reasons.push("review-feedback");
  if (!changed || changed <= failure) reasons.push("reopen");
  if (!v || checked < changed) reasons.push("missing-or-stale-build");
  if (target && (v?.version !== target.version || v?.head !== target.head)) {
    reasons.push("different-build");
  }
  for (const key of checks) {
    const status = v?.checks?.[key] ?? "untested";
    if (!["pass", "fail", "skipped", "untested"].includes(status)) {
      throw new Error("Invalid verification status");
    }
    if (status !== "pass") reasons.push(`${key}:${status}`);
  }
  const verified = reasons.length === 0;
  const recovered = verified && player?.version === v?.version &&
    confirmed >= changed && confirmed > failure;
  const state = recovered
    ? "recovered"
    : verified
    ? "verified"
    : changed > failure
    ? "changed"
    : "open";
  return { state, verified, recovered, reasons };
}

if (import.meta.main) {
  try {
    const { positionals, values: { claim, head, version } } = parseArgs({
      args: Deno.args,
      allowPositionals: true,
      options: {
        claim: { type: "string" },
        head: { type: "string" },
        version: { type: "string" },
      },
    });
    if (
      positionals.length !== 1 ||
      (claim !== undefined && claim !== "verified" && claim !== "recovered") ||
      ((claim || head || version) && (!head || !version))
    ) {
      throw new Error(
        "Expected one case file, optional --claim verified|recovered --head SHA --version x.y.z",
      );
    }
    const data: Followup = JSON.parse(await Deno.readTextFile(positionals[0]));
    const result = assessFollowup(
      data,
      head && version ? { head, version } : undefined,
    );
    console.log(
      JSON.stringify(
        {
          id: data.id,
          owner: data.owner,
          commentsCheckedAt: data.commentsCheckedAt,
          feedbackCheckedAt: data.feedbackCheckedAt,
          lastFailure: {
            at: data.lastFailure.at,
            version: data.lastFailure.version,
          },
          checkedVersion: data.verification?.version ?? null,
          checkedHead: data.verification?.head ?? null,
          ...result,
        },
        null,
        2,
      ),
    );
    if (claim && !result[claim]) Deno.exitCode = 1;
  } catch {
    console.error(
      "Invalid support record or arguments. Supply a case file and bind any claim to --head and --version.",
    );
    Deno.exitCode = 2;
  }
}
