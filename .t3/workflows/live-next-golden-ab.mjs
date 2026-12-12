// deno-lint-ignore-file no-undef
/**
 * T3 Code durable workflow: local Golden-clip AB regression.
 *
 * This workflow has **no automatic triggers**. It is a release gate and an
 * on-demand PR tool:
 *
 *   # release gate: latest release tag vs main (or explicit baseRef/headRef)
 *   t3 workflow start live-next-golden-ab --key release-v1 \
 *     --input '{"mode":"release"}'
 *
 *   # single PR, only when a person asks for it
 *   t3 workflow start live-next-golden-ab --key pr-143 \
 *     --input '{"prNumber":143}'
 *
 * It checks out the base and head into throwaway worktrees under
 * /Volumes/SSD/t3-workflows, runs video-analyzer/eval/golden_gate.ts, and
 * writes a release Markdown report (or updates one sticky PR comment when a
 * PR number was given).
 *
 * Honesty rule: when the Golden recordings are not reachable this workflow
 * reports missing_local_media and never claims a pass.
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

const REPO = "spacemeowx2/s3si.ts";
const GH = "/opt/homebrew/bin/gh";
const DENO = "/opt/homebrew/bin/deno";
const CLONE = "/Volumes/SSD/t3-workflows/s3si.ts.git";
const RUNS = "/Volumes/SSD/t3-workflows/runs";
const ARTIFACTS = "/Volumes/SSD/t3-workflows/artifacts";
const REPORTS = "/Volumes/SSD/t3-workflows/reports";
const MODEL_CACHE = "/Volumes/SSD/t3-workflows/models";
const MARKER = "<!-- live-next-golden-ab -->";
const LIVE_NEXT_PREFIX = "video-analyzer/live_next/";
const MODEL_FILES = [
  "detect/models/context_mnv3s_512.onnx",
  "recognition/models/ch_PP-OCRv5_rec_mobile_infer.onnx",
  "recognition/models/ppocrv5_dict.txt",
  "recognition/models/timer_digits.onnx",
  "recognition/models/timer_digits.onnx.data",
  "models_b4/icon3_v2.onnx",
  "models_b4/maprow.onnx",
];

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

const safeSlug = (value) =>
  String(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

function compactMarkdown(
  {
    number,
    headRef,
    head,
    mainSha,
    report,
    reportPath,
    mediaRoot,
    smoke,
  },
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
  const smokeFailed = smoke?.report?.verdict === "fail";
  const status = smokeFailed
    ? "smoke_5clip_failed"
    : (counts.missing_local_media ?? 0) === clips.length
    ? "missing_local_media"
    : report.verdict;
  const isPr = Number.isInteger(number);
  const title = isPr
    ? `Golden AB gate — PR #${number}`
    : `Golden AB gate — release \`${headRef}\``;
  const lines = [
    MARKER,
    `## ${title}`,
    "",
    `**Status** \`${status}\` · verdict **${report.verdict}** · head \`${
      head.slice(0, 11)
    }\``,
    isPr
      ? `**Main** \`${
        mainSha ? mainSha.slice(0, 11) : "origin/main"
      }\` vs **PR**`
      : `**Base** \`${
        mainSha ? mainSha.slice(0, 11) : "base"
      }\` vs **Head** \`${headRef}\``,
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
      `| clip | mode | lang | status | truth K/A/D | base K/A/D | head K/A/D | head ms/f |`,
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows,
      "",
    );
  }
  if (smoke?.report) {
    const smokeClips = smoke.report.clips ?? [];
    const smokeRows = smokeClips.map((clip) =>
      `| \`${clip.id}\` | ${clip.kills ?? "—"}/${clip.truth?.kills ?? "—"} | ${
        clip.deaths ?? "—"
      }/${clip.truth?.deaths ?? "—"} | ${clip.sessions ?? "—"} | ${
        (clip.anomalies ?? []).length || "—"
      } | ${clip.ms_per_frame ?? "—"} |`
    );
    lines.push(
      "",
      "### Five-clip smoke preflight",
      "",
      `Verdict \`${smoke.report.verdict}\` · ${smoke.report.fps ?? "?"} fps`,
      "",
      ...(smokeRows.length
        ? [
          "| clip | K/truth | D/truth | sessions | anomalies | ms/frame |",
          "| --- | --- | --- | --- | --- | --- |",
          ...smokeRows,
          "",
        ]
        : []),
      ...(smoke.report.reasons ?? []).map((reason) => `- ${reason}`),
      "",
    );
  }
  const perf = report.perf ?? {};
  lines.push(
    `**Perf** base ${perf.main_ms ?? "—"} · head ${
      perf.current_ms ?? "—"
    } ms/frame · ${perf.pass ? "PASS" : "FAIL"}`,
    "",
    `Report: \`${reportPath}\``,
    "",
    `<sub>Generated by the T3 workflow \`live-next-golden-ab\` (${
      isPr ? "on-demand PR mode" : "release gate"
    }).</sub>`,
    "",
  );
  return { status, markdown: lines.join("\n") };
}

const definition = T3.workflow("live-next-golden-ab", {
  version: 2,
  payload: Schema.Struct({
    mode: Schema.optional(Schema.Literals(["release", "pr"])),
    pr: Schema.optional(Schema.Number),
    prNumber: Schema.optional(Schema.Number),
    baseRef: Schema.optional(Schema.String),
    headRef: Schema.optional(Schema.String),
    dryRun: Schema.optional(Schema.Boolean),
    force: Schema.optional(Schema.Boolean),
    skipSmoke: Schema.optional(Schema.Boolean),
    harnessDir: Schema.optional(Schema.String),
    reportPath: Schema.optional(Schema.String),
  }),
  // Deliberately no triggers. Release gate and on-demand PR runs only.
  triggers: [],
  concurrency: 1,
}, (input) =>
  Effect.gen(function* () {
    const requested = input.pr ?? input.prNumber;
    const mode = requested ? "pr" : (input.mode ?? "release");
    const dryRun = input.dryRun === true;
    const number = requested ? Number(requested) : null;
    let pr = null;
    let files = [];
    let head = "";
    let headRef = input.headRef ?? "";
    let baseRef = input.baseRef ?? "main";

    if (mode === "pr") {
      if (!number) return yield* T3.skip("PR mode needs pr or prNumber");
      pr = yield* T3.step(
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
      head = pr.headRefOid;
      files = yield* T3.step(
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
        return yield* T3.skip(
          `PR #${number} does not touch ${LIVE_NEXT_PREFIX}`,
        );
      }
      headRef = pr.headRefName;
      baseRef = pr.baseRefName ?? "main";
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
        yield* Effect.tryPromise({
          try: () => mkdir(REPORTS, { recursive: true }),
          catch: (error) => new Error(`mkdir ${REPORTS}: ${error}`),
        });

        if (!existsSync(`${CLONE}/.git/HEAD`)) {
          yield* run("git", [
            "clone",
            "--filter=blob:none",
            "--no-checkout",
            `https://github.com/${REPO}.git`,
            CLONE,
          ], { timeout: 10 * 60_000 });
        }

        const fetchRef = (ref) =>
          Effect.gen(function* () {
            yield* run("git", [
              "-C",
              CLONE,
              "fetch",
              "--depth=1",
              "origin",
              ref,
            ], {
              timeout: 5 * 60_000,
            });
            const { stdout } = yield* run("git", [
              "-C",
              CLONE,
              "rev-parse",
              "FETCH_HEAD",
            ]);
            return stdout.trim();
          });

        let baseSha;
        let headSha;
        if (mode === "pr") {
          yield* run("git", [
            "-C",
            CLONE,
            "fetch",
            "--depth=1",
            "origin",
            "+refs/heads/main:refs/remotes/origin/main",
          ], { timeout: 5 * 60_000 });
          const base = yield* run("git", [
            "-C",
            CLONE,
            "rev-parse",
            "refs/remotes/origin/main",
          ]);
          baseSha = base.stdout.trim();
          yield* run("git", [
            "-C",
            CLONE,
            "fetch",
            "--depth=1",
            "origin",
            `+refs/pull/${number}/head:refs/pr/${number}`,
          ], { timeout: 5 * 60_000 });
          const headResult = yield* run("git", [
            "-C",
            CLONE,
            "rev-parse",
            `refs/pr/${number}`,
          ]);
          headSha = headResult.stdout.trim();
        } else {
          if (!headRef) {
            const { stdout } = yield* run("git", [
              "-C",
              CLONE,
              "ls-remote",
              "--tags",
              "--refs",
              "origin",
            ], { timeout: 5 * 60_000 });
            const tags = stdout.split("\n").map((line) =>
              line.split("refs/tags/")[1]
            ).filter((tag) => tag && /^v?\d/.test(tag));
            headRef = tags.sort((a, b) =>
              b.localeCompare(a, undefined, { numeric: true })
            )[0] ?? "";
          }
          if (!headRef) {
            return yield* Effect.fail(
              new Error("No release tag found; pass headRef explicitly."),
            );
          }
          baseSha = yield* fetchRef(baseRef === "main" ? "main" : baseRef);
          headSha = yield* fetchRef(headRef);
          if (baseSha === headSha) {
            return yield* Effect.fail(
              new Error(`baseRef and headRef both resolve to ${baseSha}`),
            );
          }
        }

        const slug = mode === "pr"
          ? String(number)
          : `release-${safeSlug(headRef)}`;
        const baseDir = `${RUNS}/${slug}-base`;
        const headDir = `${RUNS}/${slug}-head`;
        for (const dir of [baseDir, headDir]) {
          yield* run("git", ["-C", CLONE, "worktree", "remove", "--force", dir])
            .pipe(Effect.catch(() =>
              Effect.succeed({ stdout: "", stderr: "" })
            ));
          yield* Effect.tryPromise({
            try: () =>
              rm(dir, { recursive: true, force: true }),
            catch: () => new Error("remove failed"),
          }).pipe(Effect.catch(() => Effect.succeed(null)));
        }
        yield* run("git", [
          "-C",
          CLONE,
          "worktree",
          "add",
          "--detach",
          baseDir,
          baseSha,
        ], { timeout: 5 * 60_000 });
        yield* run("git", [
          "-C",
          CLONE,
          "worktree",
          "add",
          "--detach",
          headDir,
          headSha,
        ], { timeout: 5 * 60_000 });

        for (const rel of MODEL_FILES) {
          const cache = join(MODEL_CACHE, rel);
          mkdirSync(dirname(cache), { recursive: true });
          for (const dir of [baseDir, headDir]) {
            const target = join(dir, "video-analyzer", rel);
            mkdirSync(dirname(target), { recursive: true });
            rmSync(target, { force: true });
            symlinkSync(cache, target);
          }
        }

        const baseGate = `${baseDir}/video-analyzer/eval/golden_gate.ts`;
        const headGate = `${headDir}/video-analyzer/eval/golden_gate.ts`;
        const harnessGate = input.harnessDir
          ? `${input.harnessDir}/video-analyzer/eval/golden_gate.ts`
          : baseGate;
        if (
          existsSync(harnessGate) &&
          (input.harnessDir !== undefined || !existsSync(headGate))
        ) {
          mkdirSync(dirname(headGate), { recursive: true });
          copyFileSync(harnessGate, headGate);
        }

        return {
          slug,
          baseDir,
          headDir,
          baseSha,
          headSha,
          baseRef,
          headRef,
          headMatches: mode === "pr" ? headSha === head : true,
        };
      }),
    );

    if (!existsSync(`${prepared.headDir}/video-analyzer/eval/golden_gate.ts`)) {
      return {
        status: "no_golden_gate",
        verdict: null,
        mode,
        number,
        head: prepared.headSha,
        detail:
          "This head predates video-analyzer/eval/golden_gate.ts; nothing to compare.",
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

    const outDir = `${ARTIFACTS}/${prepared.slug}-${
      prepared.headSha.slice(0, 11)
    }`;
    if (mediaRoot && existsSync(`${mediaRoot}/golden_clips.json`)) {
      const evalDir = `${prepared.headDir}/video-analyzer/eval`;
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

    yield* Effect.tryPromise({
      try: () => mkdir(outDir, { recursive: true }),
      catch: (error) => new Error(`mkdir ${outDir}: ${error}`),
    });

    // Adopting an existing report is a comment-only path: do not spend the
    // smoke/AB budget again, and never let the smoke gate hide that report.
    const adoptReport = Boolean(
      input.reportPath && existsSync(input.reportPath),
    );
    // Fast-fail stage: five fixed clips before the 13-clip AB budget. This is
    // sequential inside smoke_5clip.ts (no concurrent ONNX/ffmpeg processes).
    const smokeStep = !adoptReport && !input.skipSmoke && mediaRoot &&
        existsSync(`${prepared.headDir}/video-analyzer/eval/smoke_5clip.ts`)
      ? yield* T3.step.try(
        "smoke-5clip",
        {
          returns: Schema.Json,
          retry: { times: 0 },
        },
        Effect.gen(function* () {
          const smokeDir = `${outDir}/smoke`;
          const executed = yield* run(DENO, [
            "run",
            "-A",
            "video-analyzer/eval/smoke_5clip.ts",
            "--media-root",
            mediaRoot,
            "--fps",
            "10",
            "--json",
            "--out",
            smokeDir,
          ], {
            cwd: prepared.headDir,
            timeout: 30 * 60_000,
            env: { S3SI_GOLDEN_MEDIA_ROOT: mediaRoot },
          }).pipe(Effect.result);
          const reportPath = `${smokeDir}/smoke_5clip.json`;
          if (!existsSync(reportPath)) {
            return yield* Effect.fail(
              executed._tag === "Failure"
                ? executed.failure
                : new Error("smoke gate wrote no report"),
            );
          }
          const report = JSON.parse(
            yield* Effect.tryPromise({
              try: () => readFile(reportPath, "utf8"),
              catch: (error) => new Error(`smoke report unreadable: ${error}`),
            }),
          );
          const stderr = executed._tag === "Success"
            ? executed.success.stderr
            : String(executed.failure);
          return {
            report,
            reportPath,
            stderrTail: stderr.split("\n").slice(-4).join("\n"),
          };
        }),
      )
      : null;
    const smokeFailed = smokeStep !== null &&
      (smokeStep.outcome !== "done" ||
        smokeStep.value.report.verdict !== "pass");
    const smoke = smokeStep === null
      ? null
      : smokeStep.outcome === "done"
      ? smokeStep.value
      : {
        report: {
          verdict: "fail",
          fps: null,
          clips: [],
          reasons: [`smoke gate run_error: ${String(smokeStep.reason)}`],
        },
        reportPath: `${outDir}/smoke/smoke_5clip.json`,
        stderrTail: "",
      };

    const evaluated = smokeFailed
      ? {
        outcome: "done",
        value: {
          report: {
            verdict: "fail",
            clips: [],
            perf: { pass: false },
            reasons: smoke.report.reasons,
          },
          reportPath: smoke.reportPath,
          stdoutTail: "skipped the 13-clip AB run after a smoke failure",
          stderrTail: smoke.stderrTail,
        },
      }
      : yield* T3.step.try(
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
                  new Error(
                    `read adopted report ${input.reportPath}: ${error}`,
                  ),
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
            prepared.baseDir,
            "--out",
            outDir,
            "--max-ms-per-frame",
            "140",
          ], {
            cwd: prepared.headDir,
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
      syncModelCache([prepared.headDir, prepared.baseDir]);
      return {
        status: "run_error",
        verdict: null,
        mode,
        number,
        head: prepared.headSha,
        detail: evaluated.reason,
        mediaRoot,
      };
    }

    syncModelCache([prepared.headDir, prepared.baseDir]);
    const compact = compactMarkdown({
      number,
      headRef: prepared.headRef,
      head: prepared.headSha,
      mainSha: prepared.baseSha,
      report: evaluated.value.report,
      reportPath: evaluated.value.reportPath,
      mediaRoot,
      smoke,
    });

    let posted = null;
    let reportMarkdownPath = null;
    if (mode === "pr" && !dryRun) {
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
    } else if (mode === "release") {
      reportMarkdownPath = `${REPORTS}/${prepared.slug}-${
        prepared.headSha.slice(0, 11)
      }.md`;
      yield* Effect.tryPromise({
        try: () => writeFile(reportMarkdownPath, compact.markdown, "utf8"),
        catch: (error) =>
          new Error(`write release report ${reportMarkdownPath}: ${error}`),
      });
    }

    // Best-effort cleanup; kept out of the journal so a failed cleanup never
    // pauses an otherwise complete run.
    yield* Effect.tryPromise({
      try: async () => {
        for (const dir of [prepared.baseDir, prepared.headDir]) {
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
      },
      catch: () => new Error("cleanup failed"),
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    return {
      status: compact.status,
      verdict: evaluated.value.report.verdict,
      mode,
      number,
      baseRef: prepared.baseRef,
      headRef: prepared.headRef,
      baseSha: prepared.baseSha,
      headSha: prepared.headSha,
      headMatches: prepared.headMatches,
      mediaRoot,
      smokeSkipped: smokeStep === null,
      smokeVerdict: smoke?.report.verdict ?? null,
      smokeReportPath: smoke?.reportPath ?? null,
      reportPath: evaluated.value.reportPath,
      reportMarkdownPath,
      posted: dryRun ? { dryRun: true } : posted,
    };
  }));

export default definition;
