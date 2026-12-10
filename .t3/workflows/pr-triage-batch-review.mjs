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
 *   gate is green, all checks are green, the PR is MERGEABLE, and the repo
 *   diff itself has no UI file.
 * - Tier 2 (any UI change, missing E2E/perf evidence, or any evidence reason)
 *   never merges without an explicit human answer. Questions are deduped by
 *   (pr, headSha) through the workflow store.
 * - At most 2 self-heal messages per (pr, headSha).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PROJECT = "/Users/spacelin/project/s3si.ts";
const REPO = "spacemeowx2/s3si.ts";
const GH = "/opt/homebrew/bin/gh";
const T3CLI = "/Users/spacelin/.local/bin/t3";
const EVIDENCE_MARKER = "<!-- s3si-pr-evidence -->";
const RETRY_CAP = 2;
const RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const UI_FILE =
  /(^gui\/|^verify\/feature-map\.json$|\.(?:html?|css|scss|sass|less|tsx|jsx|vue|svelte|astro)$)/i;
const UI_EXEMPT =
  /(?:^gui\/(?:README|CHANGELOG)|^gui\/(?:docs?|\.github)\/|\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const LIVE_NEXT_PREFIX = "video-analyzer/live_next/";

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

function isUiFile(path) {
  return UI_FILE.test(path) && !UI_EXEMPT.test(path);
}

function latestChecks(rollup) {
  const byName = new Map();
  for (const check of rollup ?? []) {
    const name = check.name ?? check.context ?? check.workflowName ?? "check";
    const states = byName.get(name) ?? [];
    states.push({
      conclusion: String(check.conclusion ?? "").toUpperCase(),
      state: String(check.state ?? "").toUpperCase(),
      status: String(check.status ?? "").toUpperCase(),
    });
    byName.set(name, states);
  }
  const failing = [];
  const pending = [];
  const cancelled = [];
  for (const [name, states] of byName) {
    const hardFail = states.some((check) =>
      ["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]
        .includes(check.conclusion) ||
      ["FAILURE", "ERROR"].includes(check.state)
    );
    const waiting = states.some((check) =>
      ["IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED"]
        .includes(check.status) || check.state === "PENDING"
    );
    const succeeded = states.some((check) =>
      check.conclusion === "SUCCESS" || check.conclusion === "NEUTRAL" ||
      check.conclusion === "SKIPPED" || check.state === "SUCCESS"
    );
    if (hardFail) failing.push(name);
    else if (waiting) pending.push(name);
    else if (!succeeded) cancelled.push(name);
  }
  return {
    total: byName.size,
    failing,
    pending,
    cancelled,
    green: byName.size > 0 && failing.length === 0 && pending.length === 0 &&
      cancelled.length === 0,
  };
}

function parseEvidence(body, headSha) {
  if (!body || !body.includes(EVIDENCE_MARKER)) return null;
  const tier = Number(/Tier\s+(\d)/i.exec(body)?.[1] ?? NaN);
  const ui = (/\*\*UI\*\*\s*(yes|no)/i.exec(body)?.[1] ?? "").toLowerCase();
  const head = /\*\*Head\*\*\s+`([0-9a-f]{7,40})`/i.exec(body)?.[1] ?? "";
  const r2 = /(https?:\/\/[^)\s]+r2\.dev[^)\s]*)/i.exec(body)?.[1] ?? null;
  const gates = {};
  for (
    const match of body.matchAll(
      /^\|\s*(static|lint|unit|invariants|E2E|performance|visual)\s*\|\s*([^|]+)\|/gmi,
    )
  ) {
    const value = match[2].toLowerCase();
    gates[match[1].toLowerCase()] = value.includes("pass")
      ? "pass"
      : value.includes("pending")
      ? "pending"
      : value.includes("fail")
      ? "fail"
      : value.includes("n/a")
      ? "n/a"
      : "unknown";
  }
  const why = [];
  const whyAt = body.indexOf("**Why not auto-merge**");
  if (whyAt >= 0) {
    for (const line of body.slice(whyAt).split("\n").slice(1)) {
      if (line.startsWith("###")) break;
      if (line.trim().startsWith("- ")) why.push(line.trim().slice(2));
    }
  }
  const gatesGreen = ["static", "lint", "unit", "invariants", "e2e"]
    .every((key) => gates[key] === "pass") &&
    ["pass", "n/a"].includes(gates.performance) &&
    ["pass", "n/a"].includes(gates.visual);
  return {
    tier: Number.isFinite(tier) ? tier : null,
    ui: ui === "yes" ? true : ui === "no" ? false : null,
    head,
    r2,
    gates,
    gatesGreen,
    why,
    stale: head !== "" && !headSha.startsWith(head),
  };
}

function tier1Eligible(pr, files, evidence) {
  return Boolean(
    evidence &&
      evidence.tier === 1 &&
      evidence.ui === false &&
      !evidence.stale &&
      evidence.gatesGreen &&
      evidence.head !== "" &&
      pr.headRefOid.startsWith(evidence.head) &&
      pr.checks.green &&
      pr.mergeable === "MERGEABLE" &&
      !pr.isDraft &&
      files.length > 0 &&
      !files.some(isUiFile) &&
      evidence.why.length === 0,
  );
}

function tier2Reason(files, evidence) {
  if (!evidence) return "missing PR Evidence comment (no E2E/perf/UI evidence)";
  if (evidence.stale) return "PR Evidence is stale for the current head";
  if (evidence.tier !== 1) {
    return evidence.why.length > 0
      ? evidence.why.slice(0, 3).join("; ")
      : "Tier 2 evidence";
  }
  if (evidence.ui !== false || files.some(isUiFile)) {
    return "UI change (forced human review)";
  }
  if (!evidence.gatesGreen) return "E2E/perf/static evidence is not all green";
  return "Tier 1 preconditions not met";
}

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
      goldenStarted: [],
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

      if (files.some((file) => file.startsWith(LIVE_NEXT_PREFIX))) {
        const started = yield* T3.step.try(
          `golden-${number}`,
          {
            returns: Schema.Json,
          },
          Effect.gen(function* () {
            const { stdout } = yield* run(T3CLI, [
              "workflow",
              "start",
              "live-next-golden-ab",
              "--key",
              `golden:${number}:${sha}`,
              "--input",
              JSON.stringify({ pr: number, dryRun }),
              "--json",
            ]);
            return JSON.parse(stdout).run;
          }),
        );
        if (started.outcome === "done") {
          result.goldenStarted.push({
            pr: number,
            runId: started.value.runId,
            status: started.value.status,
          });
        } else {
          result.errors.push(`#${number}: golden: ${started.reason}`);
        }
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
