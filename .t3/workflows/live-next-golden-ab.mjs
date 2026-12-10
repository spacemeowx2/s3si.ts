// deno-lint-ignore-file no-undef
/**
 * T3 Code durable workflow: local Golden-clip AB regression for live_next.
 *
 * Runs on the Mac mini T3 server. It checks out origin/main and the PR head
 * into throwaway worktrees under /Volumes/SSD/t3-workflows, runs the merged
 * video-analyzer/eval/golden_gate.ts, and posts one sticky Markdown comment
 * per PR+head.
 *
 * Honesty rule: when the Golden recordings are not reachable this workflow
 * reports missing_local_media and never claims a pass.
 *
 * Triggers:
 * - pullRequestsOpened (skips PRs that do not touch video-analyzer/live_next/)
 * - manual: t3 workflow start live-next-golden-ab \
 *     --key golden-manual-148 --input '{"pr":148}'
 */

import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PROJECT = "/Users/spacelin/project/s3si.ts";
const REPO = "spacemeowx2/s3si.ts";
const GH = "/opt/homebrew/bin/gh";
const DENO = "/opt/homebrew/bin/deno";
const CLONE = "/Volumes/SSD/t3-workflows/s3si.ts.git";
const RUNS = "/Volumes/SSD/t3-workflows/runs";
const ARTIFACTS = "/Volumes/SSD/t3-workflows/artifacts";
const MODEL_CACHE = "/Volumes/SSD/t3-workflows/models";
const MODEL_FILES = [
  "detect/models/context_mnv3s_512.onnx",
  "recognition/models/ch_PP-OCRv5_rec_mobile_infer.onnx",
  "recognition/models/ppocrv5_dict.txt",
  "recognition/models/timer_digits.onnx",
  "recognition/models/timer_digits.onnx.data",
  "models_b4/icon3_v2.onnx",
  "models_b4/maprow.onnx",
];
function syncModelCache(dirs) {
  for (const rel of MODEL_FILES) {
    const cache = join(MODEL_CACHE, rel);
    if (existsSync(cache)) continue;
    for (const dir of dirs) {
      const source = join(dir, "video-analyzer", rel);
      if (!existsSync(source)) continue;
      mkdirSync(dirname(cache), { recursive: true });
      copyFileSync(source, cache);
      break;
    }
  }
}
const MARKER = "<!-- live-next-golden-ab -->";
const LIVE_NEXT_PREFIX = "video-analyzer/live_next/";

const run = (bin, args, options = {}) =>
  Effect.tryPromise({
    try: async () => {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        cwd: options.cwd,
        timeout: options.timeout ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
        env: {
          ...process.env,
          ...(options.env ?? {}),
          GH_PAGER: "cat",
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          GIT_TERMINAL_PROMPT: "0",
          S3SI_LAN_HOST: process.env.S3SI_LAN_HOST ?? "SpaceI5-950",
        },
      });
      return { stdout: stdout.trim(), stderr: stderr.trim() };
    },
    catch: (error) =>
      new Error(
        `${bin} ${args.slice(0, 3).join(" ")} failed: ${
          String(error?.stderr ?? "").trim() || error?.message || error
        }`,
      ),
  });

const retry = { times: 2, schedule: Schedule.spaced("5 seconds") };

function compactMarkdown(
  { number, pr, head, mainSha, report, reportPath, mediaRoot },
) {
  const clips = report.clips ?? [];
  const counts = {};
  for (const clip of clips) {
    counts[clip.status] = (counts[clip.status] ?? 0) + 1;
  }
  const withTruth = clips.filter((clip) => clip.truth);
  const kad = (value) =>
    value
      ? `${value.kills ?? "—"}/${value.assists ?? "—"}/${value.deaths ?? "—"}`
      : "—";
  const rows = withTruth.map((clip) =>
    `| \`${clip.id}\` | ${clip.mode} | ${clip.language} | ${clip.status} | ${
      kad(clip.truth)
    } | ${kad(clip.main)} | ${kad(clip.current)} | ${clip.current?.ms ?? "—"} |`
  );
  const status = (counts.missing_local_media ?? 0) === clips.length
    ? "missing_local_media"
    : report.verdict;
  const lines = [
    MARKER,
    `## Golden AB gate — PR #${number}`,
    "",
    `**Status** \`${status}\` · verdict **${report.verdict}** · head \`${
      head.slice(0, 11)
    }\``,
    `**Main** \`${
      mainSha ? mainSha.slice(0, 11) : "origin/main"
    }\` vs **PR** \`${pr.title}\``,
    "",
    `Clips: ${
      Object.entries(counts).map(([key, value]) => `${value} ${key}`).join(
        " · ",
      )
    }`,
    "",
    mediaRoot
      ? `Local media root: \`${mediaRoot}\``
      : "Local media root: (not found)",
    "",
  ];
  if ((counts.missing_local_media ?? 0) > 0) {
    lines.push(
      "> `missing_local_media` means this machine could not read the Golden recordings (for example `/Volumes/SpaceI5-950` is not mounted). No accuracy was fabricated and this comment is not a pass.",
      "",
    );
  }
  if (rows.length > 0) {
    lines.push(
      "| clip | mode | lang | status | truth K/A/D | main K/A/D | current K/A/D | current ms/f |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows,
      "",
    );
  }
  const perf = report.perf ?? {};
  lines.push(
    `**Perf** main ${perf.main_ms ?? "—"} · current ${
      perf.current_ms ?? "—"
    } ms/frame · ${perf.pass ? "PASS" : "FAIL"}`,
    "",
    `Report: \`${reportPath}\``,
    "",
    `<sub>Generated by the T3 workflow \`live-next-golden-ab\`.</sub>`,
    "",
  );
  return { status, markdown: lines.join("\n") };
}

const definition = T3.workflow("live-next-golden-ab", {
  version: 1,
  payload: Schema.Struct({
    pr: Schema.optional(Schema.Number),
    number: Schema.optional(Schema.Number),
    dryRun: Schema.optional(Schema.Boolean),
    force: Schema.optional(Schema.Boolean),
    harnessDir: Schema.optional(Schema.String),
    reportPath: Schema.optional(Schema.String),
  }),
  triggers: [T3.pullRequests.opened({ project: PROJECT })],
  concurrency: 1,
}, (input) =>
  Effect.gen(function* () {
    const requested = input.pr ?? input.number;
    if (!requested) return yield* T3.skip("no pull request in the payload");
    const number = Number(requested);
    const dryRun = input.dryRun === true;

    const pr = yield* T3.step(
      "read-pr",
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
          "number,title,url,headRefOid,headRefName,baseRefName,state,isDraft",
        ]);
        return JSON.parse(stdout);
      }),
    );
    if (pr.state !== "OPEN") {
      return yield* T3.skip(`PR #${number} is ${pr.state}`);
    }
    const head = pr.headRefOid;

    const files = yield* T3.step(
      "read-files",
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
    if (!files.some((file) => file.startsWith(LIVE_NEXT_PREFIX))) {
      return yield* T3.skip(`PR #${number} does not touch ${LIVE_NEXT_PREFIX}`);
    }

    const prepared = yield* T3.step(
      "prepare-worktrees",
      {
        returns: Schema.Json,
        retry: { times: 2, schedule: Schedule.spaced("10 seconds") },
      },
      Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: () => mkdir(RUNS, { recursive: true }),
          catch: (error) => new Error(`mkdir ${RUNS}: ${error}`),
        });
        yield* Effect.tryPromise({
          try: () => mkdir(ARTIFACTS, { recursive: true }),
          catch: (error) => new Error(`mkdir ${ARTIFACTS}: ${error}`),
        });
        const cloneExists = existsSync(`${CLONE}/.git/HEAD`);
        if (!cloneExists) {
          yield* run("git", [
            "clone",
            "--filter=blob:none",
            "--no-checkout",
            `https://github.com/${REPO}.git`,
            CLONE,
          ], { timeout: 10 * 60_000 });
        }
        yield* run("git", [
          "-C",
          CLONE,
          "fetch",
          "--depth=1",
          "origin",
          "+refs/heads/main:refs/remotes/origin/main",
        ], { timeout: 5 * 60_000 });
        yield* run("git", [
          "-C",
          CLONE,
          "fetch",
          "--depth=1",
          "origin",
          `+refs/pull/${number}/head:refs/pr/${number}`,
        ], { timeout: 5 * 60_000 });
        const { stdout: mainSha } = yield* run("git", [
          "-C",
          CLONE,
          "rev-parse",
          "refs/remotes/origin/main",
        ]);
        const { stdout: prSha } = yield* run("git", [
          "-C",
          CLONE,
          "rev-parse",
          `refs/pr/${number}`,
        ]);
        const mainDir = `${RUNS}/${number}-main`;
        const prDir = `${RUNS}/${number}-head`;
        for (const dir of [mainDir, prDir]) {
          yield* run("git", ["-C", CLONE, "worktree", "remove", "--force", dir])
            .pipe(
              Effect.catch(() => Effect.succeed({ stdout: "", stderr: "" })),
            );
          yield* Effect.tryPromise({
            try: () => rm(dir, { recursive: true, force: true }),
            catch: () => new Error("remove failed"),
          }).pipe(Effect.catch(() => Effect.succeed(null)));
        }
        yield* run("git", [
          "-C",
          CLONE,
          "worktree",
          "add",
          "--detach",
          mainDir,
          mainSha.trim(),
        ], {
          timeout: 5 * 60_000,
        });
        yield* run("git", [
          "-C",
          CLONE,
          "worktree",
          "add",
          "--detach",
          prDir,
          prSha.trim(),
        ], {
          timeout: 5 * 60_000,
        });
        for (const rel of MODEL_FILES) {
          const cache = join(MODEL_CACHE, rel);
          mkdirSync(dirname(cache), { recursive: true });
          for (const dir of [mainDir, prDir]) {
            const target = join(dir, "video-analyzer", rel);
            mkdirSync(dirname(target), { recursive: true });
            rmSync(target, { force: true });
            symlinkSync(cache, target);
          }
        }
        const mainGate = `${mainDir}/video-analyzer/eval/golden_gate.ts`;
        const prGate = `${prDir}/video-analyzer/eval/golden_gate.ts`;
        const harnessGate = input.harnessDir
          ? `${input.harnessDir}/video-analyzer/eval/golden_gate.ts`
          : mainGate;
        if (
          existsSync(harnessGate) &&
          (input.harnessDir !== undefined || !existsSync(prGate))
        ) {
          mkdirSync(dirname(prGate), { recursive: true });
          copyFileSync(harnessGate, prGate);
        }
        return {
          mainDir,
          prDir,
          mainSha: mainSha.trim(),
          prSha: prSha.trim(),
          headMatches: prSha.trim() === head,
        };
      }),
    );

    if (
      !existsSync(`${prepared.prDir}/video-analyzer/eval/golden_gate.ts`)
    ) {
      return {
        status: "no_golden_gate",
        verdict: null,
        number,
        head,
        detail:
          "This PR head predates video-analyzer/eval/golden_gate.ts; nothing to compare.",
        mediaRoot: null,
      };
    }

    const mediaRoots = [
      process.env.S3SI_GOLDEN_MEDIA_DIR,
      process.env.S3SI_GOLDEN_MEDIA_ROOT,
      process.env.S3SI_LAN_ROOT,
      "/Volumes/SSD/s3si-golden-media",
      `${process.env.HOME}/s3si-golden-media`,
      "/Volumes/SpaceI5-950",
      `${process.env.HOME}/SpaceI5-950`,
    ].filter(Boolean);
    const mediaRoot = yield* Effect.tryPromise({
      try: async () => {
        for (const root of mediaRoots) {
          try {
            const { stdout } = await execFileAsync("/bin/ls", ["-d", root], {
              encoding: "utf8",
            });
            if (stdout.trim()) return root;
          } catch {
            // Not mounted or unreadable: report the other root or null.
          }
        }
        return null;
      },
      catch: () => new Error("media probe failed"),
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    const outDir = `${ARTIFACTS}/${number}-${head.slice(0, 11)}`;
    if (mediaRoot && existsSync(`${mediaRoot}/golden_clips.json`)) {
      const evalDir = `${prepared.prDir}/video-analyzer/eval`;
      mkdirSync(`${evalDir}/truth`, { recursive: true });
      copyFileSync(
        `${mediaRoot}/golden_clips.json`,
        `${evalDir}/golden_clips.json`,
      );
      for (const name of readdirSync(`${mediaRoot}/truth`)) {
        if (!name.endsWith(".json")) continue;
        copyFileSync(
          `${mediaRoot}/truth/${name}`,
          `${evalDir}/truth/${name}`,
        );
      }
    }
    const evaluated = yield* T3.step.try(
      "golden-gate",
      {
        returns: Schema.Json,
        retry: { times: 0 },
      },
      Effect.gen(function* () {
        if (input.reportPath && existsSync(input.reportPath)) {
          const report = JSON.parse(
            yield* Effect.tryPromise({
              try: () => readFile(input.reportPath, "utf8"),
              catch: (error) =>
                new Error(`read adopted report ${input.reportPath}: ${error}`),
            }),
          );
          return {
            report,
            reportPath: input.reportPath,
            stdoutTail: "adopted an existing report",
            stderrTail: "",
          };
        }
        yield* Effect.tryPromise({
          try: () => mkdir(outDir, { recursive: true }),
          catch: (error) => new Error(`mkdir ${outDir}: ${error}`),
        });
        const executed = yield* run(DENO, [
          "run",
          "-A",
          "video-analyzer/eval/golden_gate.ts",
          "--main-dir",
          prepared.mainDir,
          "--out",
          outDir,
          "--max-ms-per-frame",
          "140",
        ], {
          cwd: prepared.prDir,
          timeout: 3 * 60 * 60_000,
          env: mediaRoot
            ? {
              S3SI_GOLDEN_MEDIA_ROOT: mediaRoot,
              S3SI_GOLDEN_MEDIA_DIR: mediaRoot,
              S3SI_GOLDEN_MANIFEST: `${mediaRoot}/golden_clips.json`,
            }
            : {},
        }).pipe(Effect.result);
        const reportPath = `${outDir}/golden_gate.json`;
        if (!existsSync(reportPath)) {
          return yield* Effect.fail(
            executed._tag === "Failure"
              ? executed.failure
              : new Error("golden gate wrote no report"),
          );
        }
        const report = JSON.parse(
          yield* Effect.tryPromise({
            try: () => readFile(reportPath, "utf8"),
            catch: (error) => new Error(`golden report unreadable: ${error}`),
          }),
        );
        const stdout = executed._tag === "Success"
          ? executed.success.stdout
          : "";
        const stderr = executed._tag === "Success"
          ? executed.success.stderr
          : String(executed.failure);
        return {
          report,
          reportPath,
          stdoutTail: stdout.split("\n").slice(-4).join("\n"),
          stderrTail: stderr.split("\n").slice(-4).join("\n"),
        };
      }),
    );

    if (evaluated.outcome !== "done") {
      syncModelCache([prepared.prDir, prepared.mainDir]);
      return {
        status: "run_error",
        verdict: null,
        number,
        head,
        detail: evaluated.reason,
        mediaRoot,
      };
    }

    syncModelCache([prepared.prDir, prepared.mainDir]);
    const compact = compactMarkdown({
      number,
      pr,
      head,
      mainSha: prepared.mainSha,
      report: evaluated.value.report,
      reportPath: evaluated.value.reportPath,
      mediaRoot,
    });

    let posted = null;
    if (!dryRun) {
      posted = yield* T3.step.try(
        "post-comment",
        {
          returns: Schema.Json,
          retry: { times: 2, schedule: Schedule.spaced("5 seconds") },
        },
        Effect.gen(function* () {
          const { stdout } = yield* run(GH, [
            "api",
            `repos/${REPO}/issues/${number}/comments`,
            "--paginate",
          ]);
          const comments = JSON.parse(stdout);
          const existing = comments.find((comment) =>
            String(comment.body ?? "").includes(MARKER)
          );
          const bodyFile = `${outDir}/comment.md`;
          yield* Effect.tryPromise({
            try: () => writeFile(bodyFile, compact.markdown, "utf8"),
            catch: (error) => new Error(`write ${bodyFile}: ${error}`),
          });
          if (existing) {
            const payloadFile = `${outDir}/comment.json`;
            yield* Effect.tryPromise({
              try: () =>
                writeFile(
                  payloadFile,
                  JSON.stringify({ body: compact.markdown }),
                  "utf8",
                ),
              catch: (error) => new Error(`write ${payloadFile}: ${error}`),
            });
            yield* run(GH, [
              "api",
              "--method",
              "PATCH",
              `repos/${REPO}/issues/comments/${existing.id}`,
              "--input",
              payloadFile,
            ]);
            return { updated: true, commentId: existing.id };
          }
          yield* run(GH, [
            "pr",
            "comment",
            String(number),
            "--repo",
            REPO,
            "--body-file",
            bodyFile,
          ]);
          return { updated: false };
        }),
      );
    }

    // Best-effort cleanup; kept out of the journal so a failed cleanup never
    // pauses an otherwise complete run.
    yield* Effect.tryPromise({
      try: async () => {
        for (const dir of [prepared.mainDir, prepared.prDir]) {
          if (dir) {
            await execFileAsync("git", [
              "-C",
              CLONE,
              "worktree",
              "remove",
              "--force",
              dir,
            ]).catch(() => {});
            await rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        }
      },
      catch: () => new Error("cleanup failed"),
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    return {
      status: compact.status,
      verdict: evaluated.value.report.verdict,
      number,
      head,
      mediaRoot,
      reportPath: evaluated.value.reportPath,
      mainSha: prepared.mainSha,
      prSha: prepared.prSha,
      headMatches: prepared.headMatches,
      posted: dryRun ? { dryRun: true } : posted,
    };
  }));

export default definition;
