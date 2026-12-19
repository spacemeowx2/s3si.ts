/**
 * deno task support:followup <case.json>
 *   [--claim verified|recovered --head <40-hex> --version <x.y.z>]
 * Private reporting is separate from the required repository case gate.
 * Use a single Windows installer for all checks in one record.
 * Checked-at timestamps are when the maintainer reviewed each source.
 */
import { parseArgs } from "node:util";

export const checks = [
  "windowsCleanInstall",
  "windowsUpgrade",
  "obsBattleVisible",
  "concurrentReplayIsolated",
  "nextBattleRecorded",
  "translationAndFallback",
] as const;
export type Release = {
  version: string;
  head: string;
  installerSha256?: string;
};
export type Installer = Required<Release> & { publishedAt?: string };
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
    typeof value !== "string" || !Number.isFinite(ms) ||
    new Date(ms).toISOString().replace(".000Z", "Z") !== value
  ) {
    throw new Error("Use UTC timestamps like 2025-01-01T00:00:00Z");
  }
  return ms;
}

const versionPattern = /^\d+\.\d+\.\d+$/;

function release({ version, head, installerSha256 }: Release) {
  if (
    typeof version !== "string" || !versionPattern.test(version) ||
    typeof head !== "string" || !/^[0-9a-f]{40}$/.test(head) ||
    (installerSha256 !== undefined &&
      (typeof installerSha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(installerSha256)))
  ) {
    throw new Error("Expected a release version and a full commit SHA");
  }
}

export function assessFollowup(f: Followup, target?: Release) {
  if (
    !f.id?.trim() || !f.owner?.trim() ||
    typeof f.lastFailure.version !== "string" ||
    !versionPattern.test(f.lastFailure.version) ||
    (f.playerConfirmation &&
      (typeof f.playerConfirmation.version !== "string" ||
        !versionPattern.test(f.playerConfirmation.version)))
  ) {
    throw new Error("Missing case ID, owner or version");
  }
  if (target) release(target);
  const failure = time(f.lastFailure.at);
  const changed = f.changedAt === null ? 0 : time(f.changedAt);
  const v = f.verification;
  const player = f.playerConfirmation;
  if (v) release(v);
  const checked = v ? time(v.at) : 0;
  const confirmed = player ? time(player.at) : 0;
  const reasons: string[] = [];
  const latest = Math.max(failure, changed, checked, confirmed);
  const comments = time(f.commentsCheckedAt);
  const feedback = time(f.feedbackCheckedAt);
  if (Math.max(latest, comments, feedback) > Date.now()) {
    throw new Error("Unexpected future evidence");
  }
  if (comments < latest) reasons.push("review-comments");
  if (feedback < latest) reasons.push("review-feedback");
  if (!changed || changed <= failure) reasons.push("reopen");
  if (!v || checked < changed) reasons.push("missing-or-stale-build");
  if (!v?.installerSha256) reasons.push("missing-installer-sha256");
  if (target && (v?.version !== target.version || v?.head !== target.head)) {
    reasons.push("different-build");
  }
  if (
    target?.installerSha256 && target.installerSha256 !== v?.installerSha256
  ) {
    reasons.push("different-installer");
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
    confirmed >= checked && confirmed > failure;
  const state = recovered
    ? "recovered"
    : verified
    ? "verified"
    : changed > failure
    ? "changed"
    : "open";
  return { state, verified, recovered, reasons };
}

export function setupName(version: string) {
  return `s3si-setup-${version}-amd64.exe`;
}

async function githubJson(path: string) {
  const token = Deno.env.get("GH_TOKEN");
  const res = await fetch(
    `https://api.github.com/repos/spacemeowx2/s3si.ts/${path}`,
    {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Cannot verify ${path} (HTTP ${res.status})`);
  }
  return await res.json();
}

// GitHub Actions checks out only one commit. A checked-out branch or a
// locally created tag cannot establish which installer was released.
export async function publishedInstaller(
  version: string,
  get = githubJson,
): Promise<Installer> {
  if (!versionPattern.test(version)) throw new Error("Invalid shell version");
  const tag = `shell-v${version}`;
  const [ref, release] = await Promise.all([
    get(`git/ref/tags/${tag}`),
    get(`releases/tags/${tag}`),
  ]);
  const asset = release.assets?.find((a: { name: string }) =>
    a.name === setupName(version)
  );
  if (
    ref.object?.type !== "commit" || release.tag_name !== tag ||
    release.draft !== false || release.prerelease !== false ||
    !release.published_at || asset?.state !== "uploaded" ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
  ) throw new Error(`Missing published Windows installer for ${tag}`);
  return {
    version,
    head: ref.object.sha,
    installerSha256: asset.digest.slice(7),
    publishedAt: release.published_at,
  };
}

export function requireInstaller(c: Followup, build: Installer) {
  const result = assessFollowup(c, build);
  if (!build.installerSha256 || !result.verified) {
    throw new Error(`${c.id}: Windows installer or release commit mismatch`);
  }
  if (!build.publishedAt) {
    if (result.recovered) {
      throw new Error(
        `${c.id}: cannot claim player recovery before publication`,
      );
    }
    return;
  }
  const published = time(build.publishedAt);
  if (
    published > Date.now() || published < time(c.changedAt!) ||
    (result.recovered && time(c.playerConfirmation!.at) < published)
  ) {
    throw new Error(
      `${c.id}: the published release does not cover this fix and confirmation`,
    );
  }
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
    if (result.verified) {
      try {
        requireInstaller(
          data,
          await publishedInstaller(data.verification!.version),
        );
      } catch {
        console.error(
          "Cannot bind this claim to the published Windows installer and release commit.",
        );
        Deno.exit(1);
      }
    }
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
          installerSha256: data.verification?.installerSha256 ?? null,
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
