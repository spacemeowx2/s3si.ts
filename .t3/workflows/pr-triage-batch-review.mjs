// deno-lint-ignore-file no-undef
/**
 * T3 Code durable workflow: PR triage, self-heal and tiered acceptance.
 *
 * Runs on the T3 server that owns ~/.t3/workflows (or T3CODE_WORKFLOWS).
 * Install with `deno task workflows:install` or copy this file there.
 *
 * Triggers every 30 minutes. Manual trial:
 *   t3 workflow start pr-triage-batch-review \
 *     --key triage-trial-1 --input '{"dryRun":true}'
 *
 * Safety boundaries:
 * - Tier 1 squash-merge only when the CI evidence says Tier 1, UI=no, every
 *   non-macOS gate is green, all checks are green, the PR is MERGEABLE, and
 *   the repo diff itself has no UI file and no core/governance red line.
 * - Tier 2 (any UI change, any core algorithm/governance file, missing
 *   E2E/perf evidence, an explicit hold label, or requested changes) never
 *   merges without an explicit human answer. Questions are deduped by
 *   (pr, headSha) through the workflow store.
 * - At most 2 self-heal messages per (pr, headSha).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  isUiFile,
  latestChecks,
  parseEvidence,
  tier1Eligible,
  tier2Reason,
} from "./lib/pr-triage-lib.mjs";

const execFileAsync = promisify(execFile);

const PROJECT = "/Users/spacelin/project/s3si.ts";
const REPO = "spacemeowx2/s3si.ts";
const GH = "/opt/homebrew/bin/gh";
const T3CLI = "/Users/spacelin/.local/bin/t3";
const EVIDENCE_MARKER = "<!-- s3si-pr-evidence -->";
const RETRY_CAP = 2;
const RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const run = (bin, args, options = {}) =>
  Effect.tryPromise({
    try: async () => {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        cwd: options.cwd,
        timeout: options.timeout ?? 120_000,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
        env: {
          ...process.env,
          GH_PAGER: "cat",
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      });
      return { stdout: stdout.trim(), stderr: stderr.trim() };
    },
    catch: (error) =>
      new Error(
        `${bin} ${args.slice(0, 4).join(" ")} failed: ${
          String(error?.stderr ?? "").trim() || error?.message || error
        }`,
      ),
  });

const retry = { times: 3, schedule: Schedule.spaced("5 seconds") };

const workflowName = "pr-triage-batch-review";

const definition = T3.workflow(workflowName, {
  version: 1,
  payload: Schema.Struct({
    dryRun: Schema.optional(Schema.Boolean),
    scheduledAt: Schema.optional(Schema.String),
  }),
  triggers: [T3.every("30 minutes")],
  asks: {
    "pr-batch-review": "Merge, hold or reject a ready Tier 2 pull request",
  },
}, (input) =>
  Effect.gen(function* () {
    const dryRun = input.dryRun === true;
    const result = {
      dryRun,
      scanned: 0,
      tier1Merged: [],
      healed: [],
      healSkipped: [],
      tier2Asked: [],
      tier2Answered: [],
      errors: [],
    };

    const prs = yield* T3.step(
      "scan-open-prs",
      {
        returns: Schema.Json,
        retry,
      },
      Effect.gen(function* () {
        const { stdout } = yield* run(GH, [
          "pr",
          "list",
          "--repo",
          REPO,
          "--state",
          "open",
          "--limit",
          "100",
          "--json",
          [
            "number",
            "title",
            "url",
            "isDraft",
            "mergeable",
            "headRefOid",
            "headRefName",
            "isCrossRepository",
            "labels",
            "reviewDecision",
            "statusCheckRollup",
            "updatedAt",
          ].join(","),
        ]);
        return JSON.parse(stdout).map((pr) => ({
          number: pr.number,
          title: pr.title,
          url: pr.url,
          isDraft: pr.isDraft === true,
          mergeable: pr.mergeable ?? "UNKNOWN",
          headRefOid: pr.headRefOid ?? "",
          headRefName: pr.headRefName ?? "",
          isCrossRepository: pr.isCrossRepository === true,
          labels: (pr.labels ?? []).map((label) => label.name ?? label),
          checks: latestChecks(pr.statusCheckRollup),
          updatedAt: pr.updatedAt,
        }));
      }),
    );
    result.scanned = prs.length;

    const threads = yield* T3.step.try(
      "list-threads",
      {
        returns: Schema.Json,
        retry,
      },
      Effect.gen(function* () {
        const { stdout } = yield* run(T3CLI, [
          "thread",
          "list",
          "--project",
          PROJECT,
          "--json",
        ]);
        return JSON.parse(stdout).map((thread) => ({
          threadId: thread.threadId,
          title: thread.title,
          prs: (thread.pullRequests ?? []).filter((pr) => pr.state === "open")
            .map((pr) => pr.number),
        }));
      }),
    );

    const threadFor = (number) => {
      if (threads.outcome !== "done") return null;
      return threads.value.find((thread) => thread.prs.includes(number)) ??
        null;
    };

    const asStore = (key) =>
      T3.store.entry(
        key,
        Schema.Struct({
          count: Schema.optional(Schema.Number),
          at: Schema.optional(Schema.String),
          value: Schema.optional(Schema.Json),
        }),
      );

    const tier2 = [];

    for (const pr of prs) {
      const number = pr.number;
      const sha = pr.headRefOid;

      const filesResult = yield* T3.step.try(
        `files-${number}`,
        {
          returns: Schema.Json,
          retry,
        },
        Effect.gen(function* () {
          const { stdout } = yield* run(GH, [
            "api",
            `repos/${REPO}/pulls/${number}/files`,
            "--paginate",
            "--jq",
            ".[].filename",
          ]);
          return stdout.split("\n").map((line) => line.trim()).filter(Boolean);
        }),
      );
      const files = filesResult.outcome === "done" ? filesResult.value : [];
      if (filesResult.outcome !== "done") {
        result.errors.push(`#${number}: changed files: ${filesResult.reason}`);
      }

      const evidenceResult = yield* T3.step.try(
        `evidence-${number}`,
        {
          returns: Schema.Json,
          retry,
        },
        Effect.gen(function* () {
          const { stdout } = yield* run(GH, [
            "pr",
            "view",
            String(number),
            "--repo",
            REPO,
            "--json",
            "comments",
          ]);
          const comments = JSON.parse(stdout).comments ?? [];
          const found = comments.filter((comment) =>
            String(comment.body ?? "").includes(EVIDENCE_MARKER)
          ).at(-1);
          return parseEvidence(found?.body, sha);
        }),
      );
      const evidence = evidenceResult.outcome === "done"
        ? evidenceResult.value
        : null;
      if (evidenceResult.outcome !== "done") {
        result.errors.push(`#${number}: evidence: ${evidenceResult.reason}`);
      }

      const eligible = tier1Eligible(pr, files, evidence);

      // 1. CI red or merge conflict: nudge the linked T3 thread, at most twice
      //    for this exact headSha.
      if (
        pr.checks.failing.length > 0 || pr.mergeable === "CONFLICTING"
      ) {
        const thread = threadFor(number);
        const retryEntry = asStore(`pr-triage:retry:${number}:${sha}`);
        const retryState = yield* T3.step.try(
          `retry-${number}`,
          {
            returns: Schema.Json,
          },
          Effect.gen(function* () {
            const current = yield* retryEntry.get;
            const count = current._tag === "Some"
              ? Number(current.value.count ?? 0)
              : 0;
            const lastAt = current._tag === "Some"
              ? Date.parse(String(current.value.at ?? ""))
              : 0;
            if (count >= RETRY_CAP) {
              return { sent: false, count, capped: true };
            }
            if (lastAt && Date.now() - lastAt < RETRY_COOLDOWN_MS) {
              return { sent: false, count, cooldown: true };
            }
            if (!thread) {
              return { sent: false, count, noThread: true };
            }
            const failing = pr.checks.failing.slice(0, 6).join(", ") ||
              "unknown";
            const conflict = pr.mergeable === "CONFLICTING"
              ? `Merge conflict: rebase on origin/main (git fetch origin main && git rebase origin/main), resolve, push.`
              : `CI is red (${failing}). Read the failing logs, fix the root cause, run deno fmt/lint/test, push.`;
            const message = [
              `[pr-triage auto-heal] PR #${number} ${pr.url}`,
              `head=${sha} mergeable=${pr.mergeable} checks=${
                pr.checks.green ? "green" : "red"
              }`,
              conflict,
              `Do not change UI or unrelated files. Keep the PR scoped. This is automatic attempt ${
                count + 1
              }/${RETRY_CAP} for this head.`,
            ].join("\n");
            yield* run(T3CLI, ["thread", "send", thread.threadId, message], {
              timeout: 60_000,
            });
            yield* retryEntry.set({
              count: count + 1,
              at: new Date().toISOString(),
            });
            return { sent: true, count: count + 1 };
          }),
        );
        if (retryState.outcome === "done" && retryState.value.sent) {
          result.healed.push({
            pr: number,
            thread: thread?.threadId,
            ...retryState.value,
          });
        } else {
          result.healSkipped.push({
            pr: number,
            ...(retryState.outcome === "done"
              ? retryState.value
              : { reason: retryState.reason }),
          });
        }
      }

      // 2. Tier 1: strict trust boundary, re-read the head immediately before
      //    merging and use --match-head-commit so a moved head cannot merge.
      if (eligible) {
        const mergeResult = yield* T3.step.try(
          `merge-${number}`,
          {
            returns: Schema.Json,
            retry: { times: 1, schedule: Schedule.spaced("10 seconds") },
          },
          Effect.gen(function* () {
            const { stdout } = yield* run(GH, [
              "pr",
              "view",
              String(number),
              "--repo",
              REPO,
              "--json",
              "headRefOid,mergeable,statusCheckRollup,isDraft",
            ]);
            const now = JSON.parse(stdout);
            const checks = latestChecks(now.statusCheckRollup);
            if (
              now.headRefOid !== sha || now.mergeable !== "MERGEABLE" ||
              now.isDraft === true || !checks.green
            ) {
              return {
                merged: false,
                reason: "head/checks changed before merge",
              };
            }
            if (dryRun) return { merged: false, reason: "dry-run" };
            yield* run(GH, [
              "pr",
              "merge",
              String(number),
              "--repo",
              REPO,
              "--squash",
              "--match-head-commit",
              sha,
            ]);
            return { merged: true };
          }),
        );
        if (mergeResult.outcome === "done" && mergeResult.value.merged) {
          result.tier1Merged.push({ pr: number, head: sha });
          // Clean up the merged branch so a stale remote branch cannot be
          // reused by accident. Fork branches live in another repository and
          // must never be deleted from the base repo.
          if (!pr.isCrossRepository && pr.headRefName) {
            const cleanup = yield* T3.step.try(
              `cleanup-${number}`,
              {
                returns: Schema.Json,
                retry: { times: 1, schedule: Schedule.spaced("5 seconds") },
              },
              Effect.gen(function* () {
                yield* run(GH, [
                  "api",
                  "-X",
                  "DELETE",
                  `repos/${REPO}/git/refs/heads/${pr.headRefName}`,
                ]);
                return { deleted: true, branch: pr.headRefName };
              }),
            );
            if (cleanup.outcome !== "done") {
              // GitHub may already have deleted the branch (repo setting);
              // that is not a merge failure, only a note for the next scan.
              result.errors.push(
                `#${number}: merged, branch cleanup skipped: ${cleanup.reason}`,
              );
            }
          }
        } else {
          result.errors.push(
            `#${number}: tier1 merge not performed: ${
              mergeResult.outcome === "done"
                ? mergeResult.value.reason
                : mergeResult.reason
            }`,
          );
        }
        continue;
      }

      // 3. Tier 2: only ready (all checks green, mergeable) PRs go to the
      //    batch human review queue.
      const ready = pr.checks.green && pr.mergeable === "MERGEABLE" &&
        !pr.isDraft;
      if (ready) {
        tier2.push({
          pr,
          files,
          evidence,
          reason: tier2Reason(files, evidence),
        });
      }
    }

    const questions = [];
    for (const item of tier2) {
      const { pr, files, evidence, reason } = item;
      const number = pr.number;
      const sha = pr.headRefOid;
      const askedKey = dryRun
        ? `pr-triage:dry-asked:${number}:${sha}`
        : `pr-triage:asked:${number}:${sha}`;
      const asked = yield* T3.step(
        `check-asked-${number}`,
        {
          returns: Schema.Json,
        },
        Effect.gen(function* () {
          const current = yield* asStore(askedKey).get;
          if (current._tag === "Some") return { asked: true };
          yield* asStore(askedKey).set({
            at: new Date().toISOString(),
            value: { sha },
          });
          return { asked: false };
        }),
      );
      if (asked.asked) continue;

      const ui = evidence?.ui === true || files.some(isUiFile);
      const title = [
        `${dryRun ? "[DRY RUN] " : ""}PR #${number}: ${pr.title}`,
        pr.url,
        `UI: ${ui ? "yes" : "no"} · Tier ${evidence?.tier ?? "?"} · head ${
          sha.slice(0, 11)
        }`,
        evidence?.r2 ? `Review page: ${evidence.r2}` : "Review page: (none)",
        `Why review: ${reason}`,
      ].join("\n");

      questions.push({
        item,
        answer: T3.ask(`ask-pr-${number}`, {
          title,
          kind: "pr-batch-review",
          choices: [
            {
              value: "merge",
              description: "Squash merge now (head must not move)",
            },
            { value: "hold", description: "Leave open, no action" },
            {
              value: "reject",
              description: "Request changes with a reason",
              requireReason: true,
            },
          ],
          links: evidence?.r2
            ? [{ label: "Interactive review page", url: evidence.r2 }]
            : [],
          data: {
            pr: number,
            url: pr.url,
            headSha: sha,
            ui,
            tier: evidence?.tier ?? null,
            r2: evidence?.r2 ?? null,
            reason,
          },
          timeout: "24 hours",
        }),
      });
    }

    // Open every Tier 2 question at once so a batch review does not take one
    // timeout per pull request. A 24h timeout bounds a run whose reviewer is
    // away; the (pr, headSha) store key prevents re-asking the same head.
    const answers = questions.length === 0 ? [] : yield* Effect.all(
      questions.map((question) => question.answer),
      { concurrency: questions.length },
    );

    for (let index = 0; index < questions.length; index++) {
      const { item } = questions[index];
      const answer = answers[index];
      if (!answer || answer._tag !== "Some") continue;
      const { pr } = item;
      const number = pr.number;
      const sha = pr.headRefOid;
      const choice = String(answer.value.choice);
      const decision = yield* T3.step.try(
        `act-${number}`,
        {
          returns: Schema.Json,
        },
        Effect.gen(function* () {
          if (choice === "hold") return { action: "hold" };
          if (choice === "merge") {
            if (dryRun) {
              return { action: "merge", performed: false, reason: "dry-run" };
            }
            const { stdout } = yield* run(GH, [
              "pr",
              "view",
              String(number),
              "--repo",
              REPO,
              "--json",
              "headRefOid,mergeable,statusCheckRollup",
            ]);
            const now = JSON.parse(stdout);
            const checks = latestChecks(now.statusCheckRollup);
            if (now.headRefOid !== sha) {
              return {
                action: "merge",
                performed: false,
                reason: "head moved",
              };
            }
            if (now.mergeable !== "MERGEABLE" || !checks.green) {
              return {
                action: "merge",
                performed: false,
                reason: "not mergeable or checks not green",
              };
            }
            yield* run(GH, [
              "pr",
              "merge",
              String(number),
              "--repo",
              REPO,
              "--squash",
              "--match-head-commit",
              sha,
            ]);
            return { action: "merge", performed: true };
          }
          const why = String(answer.value.reason ?? "Rejected in batch review");
          yield* run(GH, [
            "pr",
            "review",
            String(number),
            "--repo",
            REPO,
            "--request-changes",
            "--body",
            `${why}\n\n_Rejected by the T3 batch-review workflow._`,
          ]);
          return { action: "reject", performed: true };
        }),
      );
      const outcome = decision.outcome === "done"
        ? decision.value
        : { action: choice, performed: false, reason: decision.reason };
      yield* asStore(`pr-triage:decision:${number}:${sha}`).set({
        at: new Date().toISOString(),
        value: { choice, ...outcome },
      });
      result.tier2Asked.push({ pr: number, choice });
      result.tier2Answered.push({ pr: number, ...outcome });
    }

    return result;
  }));

export default definition;
