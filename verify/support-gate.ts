/**
 * Validate every tracked support claim. An open case is visible work, not a
 * failed build. A claimed fix must identify the installer that was exercised.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  assessFollowup,
  checks,
  type Followup,
  type Installer,
  publishedInstaller,
  requireInstaller,
  setupName,
} from "./support-followup.ts";

type Case = Followup & { state: ReturnType<typeof assessFollowup>["state"] };

function fields(value: unknown, allowed: readonly string[]) {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new Error(
      "Unexpected case fields. Keep identifiable details private.",
    );
  }
}

function validateCase(c: Case) {
  fields(c, [
    "id",
    "owner",
    "state",
    "lastFailure",
    "changedAt",
    "commentsCheckedAt",
    "feedbackCheckedAt",
    "verification",
    "playerConfirmation",
  ]);
  // Never put unvalidated input (including parser errors) into public logs.
  for (const key of [c.id, c.owner]) {
    if (typeof key !== "string" || !/^[a-z][a-z0-9-]{1,63}$/.test(key)) {
      throw new Error("Use anonymous case and owner slugs");
    }
  }
  fields(c.lastFailure, ["version", "at"]);
  if (c.playerConfirmation !== null) {
    fields(c.playerConfirmation, ["version", "at"]);
  }
  if (c.verification !== null) {
    fields(c.verification, [
      "version",
      "head",
      "installerSha256",
      "at",
      "checks",
    ]);
    fields(c.verification.checks, checks);
  }
  const result = assessFollowup(c);
  if (c.state !== result.state) {
    throw new Error(
      `${c.id}: unsupported state. Evidence shows ${result.state} (${
        result.reasons.join(", ") || "no matching player confirmation"
      }).`,
    );
  }
  return result;
}

export async function releaseCandidate(
  tag: string,
  head: string,
  dir: string,
): Promise<Installer> {
  const version = /^shell-v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (!version || !/^[0-9a-f]{40}$/.test(head)) {
    throw new Error("Invalid shell tag or commit");
  }
  const bytes = await Deno.readFile(join(dir, setupName(version)));
  if (!bytes.length) throw new Error("Empty Windows installer");
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return { version, head, installerSha256: new Uint8Array(hash).toHex() };
}

export async function checkSupportCases(
  cases: Case[],
  candidate?: Installer,
  lookup = publishedInstaller,
) {
  if (!Array.isArray(cases)) {
    throw new Error("Expected an array of support cases");
  }
  const seen = new Set<string>();
  const releases = new Map<string, Installer>();
  const lines: string[] = [];
  for (const c of cases) {
    const result = validateCase(c);
    if (seen.has(c.id)) throw new Error("Duplicate support case");
    seen.add(c.id);
    const v = c.verification;
    if (result.verified && v) {
      if (candidate && candidate.version !== v.version) {
        lines.push(
          `${c.id} [${c.owner}] historical record for ${v.version}, outside this release`,
        );
        continue;
      }
      const build = candidate ?? releases.get(v.version) ??
        await lookup(v.version);
      releases.set(v.version, build);
      requireInstaller(c, build);
    }
    const detail = result.verified
      ? [
        v?.version,
        result.recovered ? "confirmed" : "awaiting player confirmation",
      ]
      : result.reasons;
    const reviews = result.recovered
      ? ""
      : ` (last failure on ${c.lastFailure.version}, comments checked ${c.commentsCheckedAt}, feedback checked ${c.feedbackCheckedAt})`;
    lines.push(
      `- ${c.id} [${c.owner}] ${result.state}${reviews} — ${detail.join(", ")}`,
    );
  }
  // Retain this regression even after recovery. Emptying or replacing the
  // register with the fictional unit-test example must never turn it green.
  if (!seen.has("win-live-entry-0116")) {
    throw new Error("Missing win-live-entry-0116");
  }
  return lines;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      args: Deno.args,
      allowPositionals: false,
      options: {
        tag: { type: "string" },
        head: { type: "string" },
        "release-dir": { type: "string" },
      },
    });
    const { tag, head, "release-dir": dir } = values;
    if (Deno.args.length && (!tag || !head || !dir)) {
      throw new Error("Supply tag, head and release-dir together");
    }
    const candidate = tag && head && dir
      ? await releaseCandidate(tag, head, dir)
      : undefined;
    if (candidate) {
      console.log(
        `Windows ${candidate.version} at ${candidate.head}, installer SHA-256 ${candidate.installerSha256}`,
      );
    }
    const cases = JSON.parse(
      await Deno.readTextFile("verify/support-cases.json"),
    );
    const lines = await checkSupportCases(cases, candidate);
    for (const line of lines) console.log(line);
  } catch (e) {
    console.error(
      "Support follow-up failed:",
      e instanceof SyntaxError
        ? "invalid JSON"
        : e instanceof Error
        ? e.message
        : "invalid record",
    );
    Deno.exitCode = 1;
  }
}
