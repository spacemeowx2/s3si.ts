import { assertEquals, fail } from "../dev_deps.ts";
import {
  buildPrEvidence,
  type EvidencePreview,
  type PrEvidence,
} from "./pr-evidence.ts";
import type { ChecksEvidence, PerformanceEvidence } from "./risk.ts";
import type { CheckStatus, FeatureMap } from "./types.ts";
import {
  buildReviewPageModel,
  renderReviewPage,
  selfCheckReviewPage,
  shotAssetName,
} from "./review-page.ts";
import {
  LOCAL_REPRO_COMMAND,
  localReproCommand,
  PREVIEW_RETENTION_DAYS,
} from "./review-shared.ts";
import {
  planPreviewUpload,
  publishPreview,
  R2_REQUIRED_ENV,
  readR2Config,
} from "./r2-upload.ts";
import { renderEvidenceComment } from "./pr-comment.ts";
import { runPreviewRuntimeCheck } from "./preview-check.ts";
import { findChromiumBinary } from "./cdp.ts";
import { join } from "node:path";
import {
  diffKernelStateGraphs,
  KERNEL_STATE_GRAPH,
} from "../video-analyzer/live_next/kernel/graph.ts";
import type { LiveNextEvidence } from "./live-next-types.ts";
import { renderLiveNextWorkbench } from "./live-next-charts.ts";
import { parseEvidenceComments } from "./proof/evidence.ts";

function assert(cond: boolean, msg?: string): void {
  if (!cond) throw new Error(msg ?? "Assertion failed");
}

const FEATURE_MAP: FeatureMap = {
  version: 1,
  repo: "example/s3si.ts",
  features: [
    {
      id: "gui.profiles",
      title: "Profiles",
      userFacingName: "Profiles",
      area: "gui",
      ownerPaths: ["gui/"],
      description: "",
      invariants: ["INV-1"],
      uiSelectors: { main: "main.main" },
      verifiers: [],
    },
    {
      id: "verify.evidence",
      title: "PR evidence",
      userFacingName: "PR evidence gate",
      area: "cli",
      ownerPaths: ["verify/"],
      description: "",
      invariants: [],
      verifiers: [],
    },
  ],
};

const GREEN_CHECKS: ChecksEvidence = {
  static: "pass",
  lint: "pass",
  unit: "pass",
  invariants: "pass",
  e2e: "pass",
  items: [
    { id: "INV-1", status: "pass", detail: "never regress a killed player" },
    { id: "INV-2", status: "pass", detail: "state machine terminates" },
  ],
};

const FLAT_PERF: PerformanceEvidence = {
  measured: true,
  verdict: "pass",
  baseline: {
    durationMs: 3000,
    memoryMb: 210,
    binaryBytes: 409600,
    perFrameMs: 1,
  },
  current: {
    durationMs: 3030,
    memoryMb: 214,
    binaryBytes: 421888,
    perFrameMs: 1.01,
  },
  thresholds: { durationPct: 5, memoryPct: 10, binaryPct: 2 },
};

const PREVIEW: EvidencePreview = {
  url: "https://pub-example.r2.dev/pr-301/abc301/index.html",
  expiresAt: "2027-01-09T00:00:00.000Z",
  bucket: "s3si-pr-previews",
  assets: {
    "gui.upload.auth:before":
      "https://pub-example.r2.dev/pr-301/abc301/assets/a-before.png",
    "gui.upload.auth:after":
      "https://pub-example.r2.dev/pr-301/abc301/assets/a-after.png",
    "gui.upload.auth:diff":
      "https://pub-example.r2.dev/pr-301/abc301/assets/a-diff.png",
    "gui.overview.idle:before":
      "https://pub-example.r2.dev/pr-301/abc301/assets/b-before.png",
    "gui.overview.idle:after":
      "https://pub-example.r2.dev/pr-301/abc301/assets/b-after.png",
  },
};

function uiEvidence(
  overrides: { preview?: EvidencePreview | null } = {},
): PrEvidence {
  const changed = buildPrEvidence({
    context: {
      prNumber: 301,
      title: "Tweak upload card spacing",
      url: "https://example.test/pull/301",
      author: "squid",
      headBranch: "ui/spacing",
      baseBranch: "main",
      headSha: "abc301def567",
      repository: "example/s3si.ts",
    },
    changedFiles: [
      { path: "gui/src/style.css", additions: 4, deletions: 2 },
      { path: "gui/src/App.tsx", additions: 10, deletions: 1 },
      { path: "verify/r2-preview.test.ts", additions: 40, deletions: 0 },
    ],
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: FLAT_PERF,
    ui: {
      schemaVersion: 1,
      generatedAt: "2026-12-10T00:00:00.000Z",
      status: "pass",
      touchesUi: true,
      changedFiles: ["gui/src/style.css"],
      consoleErrors: [],
      pageErrors: [],
      scenarios: [
        {
          id: "gui.upload.auth",
          title: "Upload · auth",
          featureId: "gui.profiles",
          status: "pass",
          durationMs: 12,
          details: "Visual diff 4.120% within 5.000%",
          beforePath: "/tmp/shots/auth-before.png",
          afterPath: "/tmp/shots/auth-after.png",
          diffPath: "/tmp/shots/auth-diff.png",
          diffRatio: 0.0412,
          threshold: 0.05,
        },
        {
          id: "gui.overview.idle",
          title: "Overview · idle",
          featureId: "gui.profiles",
          status: "pass",
          durationMs: 9,
          details: "Visual diff 0.000%",
          beforePath: "/tmp/shots/idle-before.png",
          afterPath: "/tmp/shots/idle-after.png",
          diffRatio: 0,
          threshold: 0.05,
        },
        {
          id: "gui.brand.new",
          title: "New brand panel",
          featureId: "gui.profiles",
          status: "pass",
          durationMs: 8,
          details: "new scenario",
          afterPath: "/tmp/shots/new-after.png",
          threshold: 0.05,
        },
      ],
    },
    review: overrides.preview === null
      ? undefined
      : overrides.preview ?? PREVIEW,
  });
  return changed;
}

function noPreviewEvidence(): PrEvidence {
  return uiEvidence({ preview: null });
}

Deno.test("PR comment links the interactive page and states the 30-day expiry", () => {
  const comment = renderEvidenceComment(uiEvidence());
  assert(
    comment.includes(
      `[🔍 Open the interactive PR review page →](${PREVIEW.url})`,
    ),
    "interactive page link missing",
  );
  assert(
    comment.includes(`${PREVIEW_RETENTION_DAYS} days after generation`),
    "retention window missing",
  );
  assert(
    comment.includes(PREVIEW.expiresAt.slice(0, 10)),
    "expiry date missing",
  );
  assert(
    comment.includes(
      "gh pr checkout 301 && deno task verify:ui",
    ),
    "local repro command missing",
  );
  assert(comment.includes("s3si-pr-previews"), "bucket name missing");
  assert(comment.includes("Tier 2"), "tier heading missing");
});

/**
 * Regression for PR #152: a zero-UI PR reported `overlay.live-hud` as
 * "1 changed · diff 0.005 %" because Canvas2D tick-label glyphs landed one
 * device pixel apart between the baseline and PR captures. Sub-noise diffs must
 * collapse into the unchanged block, while real changes keep surfacing.
 */
function noiseEvidence(
  diffRatio: number,
  threshold: number,
  status: CheckStatus = "pass",
): PrEvidence {
  return buildPrEvidence({
    context: {
      prNumber: 152,
      title: "Verify-only change",
      url: "https://example.test/pull/152",
      author: "squid",
      headBranch: "chore/noise",
      baseBranch: "main",
      headSha: "4f6e93edc2ce",
      repository: "example/s3si.ts",
    },
    changedFiles: [{
      path: "verify/pr-comment.ts",
      additions: 3,
      deletions: 1,
    }],
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: FLAT_PERF,
    ui: {
      schemaVersion: 1,
      generatedAt: "2026-12-10T00:00:00.000Z",
      status: "pass",
      touchesUi: false,
      changedFiles: [],
      consoleErrors: [],
      pageErrors: [],
      scenarios: [{
        id: "overlay.live-hud",
        title: "OBS overlay HUD",
        featureId: "gui.profiles",
        status,
        durationMs: 12,
        details: "Visual diff",
        beforePath: "/tmp/shots/overlay-before.png",
        afterPath: "/tmp/shots/overlay-after.png",
        diffPath: "/tmp/shots/overlay-diff.png",
        diffRatio,
        threshold,
      }],
    },
  });
}

Deno.test("anti-aliasing noise below the gate is never reported as changed", () => {
  const comment = renderEvidenceComment(noiseEvidence(0.00005, 0.0015));
  assert(
    comment.includes("0 changed · 1 unchanged"),
    `0.005% glyph noise must collapse to unchanged, got: ${
      comment.match(/### Visual evidence[^\n]*/)?.[0]
    }`,
  );
  assert(
    !comment.includes("Visual evidence — 1 changed"),
    "sub-threshold noise must not be labelled as a UI change",
  );
});

Deno.test("a real pixel change above the noise floor stays expanded", () => {
  const comment = renderEvidenceComment(noiseEvidence(0.0009, 0.0015));
  assert(
    comment.includes("1 changed · 0 unchanged"),
    "0.090% against a 0.150% gate must still be reviewed",
  );
});

Deno.test("a failing scenario is changed even with a zero diff", () => {
  const comment = renderEvidenceComment(noiseEvidence(0, 0.0015, "fail"));
  assert(comment.includes("1 changed · 0 unchanged"), "failures stay expanded");
});

Deno.test("changed scenarios are a compact text summary; 0% scenarios are omitted", () => {
  const comment = renderEvidenceComment(uiEvidence());
  const changedIndex = comment.indexOf("Upload · auth");
  const newScenarioIndex = comment.indexOf("New brand panel");
  const unchangedIndex = comment.indexOf("Overview · idle");
  assert(changedIndex > 0, "changed scenario missing");
  assert(newScenarioIndex > 0, "new scenario missing");
  assertEquals(unchangedIndex, -1, "pixel-identical scenario must be omitted");
  assert(
    comment.includes("1 unchanged") || comment.includes("2 unchanged"),
    "unchanged count missing from the heading",
  );
  assert(
    comment.includes(`${PREVIEW.url}`),
    "full-width R2 review page link missing",
  );
  assert(
    comment.includes("Open the full-width interactive slider / diff page"),
    "visual summary must link to the R2 page",
  );
});

Deno.test("the evidence comment never trips the marker parser", () => {
  const parsed = parseEvidenceComments([{
    id: 1,
    body: renderEvidenceComment(uiEvidence()),
  }]);
  assertEquals(parsed.issues, []);
  assertEquals(parsed.blocks, []);
});

Deno.test("the PR comment never embeds a thumbnail table or empty diff cells", () => {
  const comment = renderEvidenceComment(uiEvidence());
  assert(
    !comment.includes("| Scenario | Before (main) | After (PR) | Diff |"),
    "four-column thumbnail table returned",
  );
  assert(
    !comment.includes("<img "),
    "inline screenshot markup returned",
  );
  assert(
    !/<td>—<\/td>/.test(comment) && !comment.includes("| — | — |"),
    "empty before/diff cells returned",
  );
  assert(
    comment.includes("New brand panel") && comment.includes("new scenario"),
    "new scenario should be a text summary, not an empty image row",
  );
});

Deno.test("comment degrades to artifact-only when no R2 preview exists", () => {
  const comment = renderEvidenceComment(noPreviewEvidence());
  assert(
    comment.includes("Interactive review page unavailable for this run"),
    "fallback heading missing",
  );
  assert(comment.includes("`pr-evidence`"), "artifact pointer missing");
  assert(
    comment.includes(PREVIEW_RETENTION_DAYS.toString()) &&
      comment.includes("gh pr checkout 301"),
    "expiry + repro copy must survive the fallback",
  );
  assert(
    !comment.includes('<img src="https://'),
    "no remote images should be embedded without R2",
  );
});

Deno.test("missing R2 credentials publish nothing and never throw", async () => {
  const env: Record<string, string> = {};
  const result = await publishPreview({
    prNumber: 301,
    headSha: "abc301def567",
    generatedAt: "2026-12-10T00:00:00.000Z",
    html: new TextEncoder().encode("<html></html>"),
    evidence: new TextEncoder().encode("{}"),
    assets: [],
  }, {
    env: (key) => env[key],
    fetchImpl: () => {
      throw new Error("network must not be touched without credentials");
    },
  });
  assertEquals(result.uploaded, false);
  assert(
    (result.reason ?? "").includes("missing R2 configuration"),
    "reason must explain the degradation",
  );
  for (const key of R2_REQUIRED_ENV) {
    assert((result.reason ?? "").includes(key), `missing ${key} not reported`);
  }

  const config = readR2Config((key) => env[key]);
  assertEquals(config.config, null);

  const comment = renderEvidenceComment(noPreviewEvidence());
  assert(comment.includes("unavailable"), "comment must degrade too");
});

Deno.test("preview upload plan uses pr-<num>/<sha>/ keys and explicit content types", () => {
  const plan = planPreviewUpload({
    prNumber: 301,
    headSha: "abc301def5678901",
    generatedAt: "2026-12-10T00:00:00.000Z",
    html: new TextEncoder().encode("<!doctype html>"),
    evidence: new TextEncoder().encode("{}"),
    assets: [
      {
        scenarioId: "gui.upload.auth",
        kind: "before",
        name: shotAssetName("gui.upload.auth", "before"),
        bytes: new Uint8Array([1, 2, 3]),
      },
    ],
  });
  assertEquals(plan.prefix, "pr-301/abc301def567");
  assertEquals(plan.pageKey, "pr-301/abc301def567/index.html");
  assertEquals(
    plan.assetKeys["gui.upload.auth:before"],
    "pr-301/abc301def567/assets/gui.upload.auth-before.png",
  );
  const page = plan.files.find((file) => file.key === plan.pageKey);
  assertEquals(page?.contentType, "text/html; charset=utf-8");
  const png = plan.files.find((file) => file.key.endsWith(".png"));
  assertEquals(png?.contentType, "image/png");
  assertEquals(
    plan.expiresAt,
    new Date(Date.parse("2026-12-10T00:00:00.000Z") + 30 * 86_400_000)
      .toISOString(),
  );
});

Deno.test("publishPreview PUTs every object and rewrites asset URLs", async () => {
  const env: Record<string, string> = {
    R2_ACCOUNT_ID: "acc",
    R2_BUCKET: "s3si-pr-previews",
    R2_PUBLIC_BASE_URL: "https://pub-test.r2.dev/",
    CLOUDFLARE_API_TOKEN: "token",
  };
  const calls: Array<{ url: string; method: string; contentType: string }> = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      contentType: headers["Content-Type"] ?? "",
    });
    if ((init?.method ?? "GET") === "HEAD") {
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
  }) as typeof fetch;

  const result = await publishPreview({
    prNumber: 301,
    headSha: "abc301def567",
    generatedAt: "2026-12-10T00:00:00.000Z",
    html: new TextEncoder().encode("<!doctype html>"),
    evidence: new TextEncoder().encode("{}"),
    assets: [
      {
        scenarioId: "gui.upload.auth",
        kind: "after",
        name: shotAssetName("gui.upload.auth", "after"),
        bytes: new Uint8Array([1]),
      },
    ],
  }, { env: (key) => env[key], fetchImpl, verifyPublic: true });

  assertEquals(result.uploaded, true);
  assertEquals(
    result.pageUrl,
    "https://pub-test.r2.dev/pr-301/abc301def567/index.html",
  );
  assertEquals(
    result.assets?.["gui.upload.auth:after"],
    "https://pub-test.r2.dev/pr-301/abc301def567/assets/gui.upload.auth-after.png",
  );
  const puts = calls.filter((call) => call.method === "PUT");
  assertEquals(puts.length, 3, "png + index.html + evidence.json");
  assert(
    puts[0].url.startsWith(
      "https://api.cloudflare.com/client/v4/accounts/acc/r2/buckets/s3si-pr-previews/objects/",
    ),
    "upload must use the R2 REST object endpoint",
  );
  assertEquals(puts[0].contentType, "image/png");
  const html = puts.find((call) => call.url.endsWith("/index.html"));
  assertEquals(html?.contentType, "text/html; charset=utf-8");
  assert(
    calls.some((call) => call.method === "HEAD"),
    "public HEAD check missing",
  );
  assertEquals(result.bucket, "s3si-pr-previews");
  assertEquals(result.expiresAt, "2027-01-09T00:00:00.000Z");
});

Deno.test("review page renders all sections and passes the static self-check", () => {
  const evidence = uiEvidence();
  const model = buildReviewPageModel({
    evidence,
    featureMap: FEATURE_MAP,
    assets: evidence.review?.assets,
    pageUrl: evidence.review?.url,
  });
  const html = renderReviewPage(model);
  assertEquals(selfCheckReviewPage(html, model), []);

  assert(html.includes("Interactive visual review"), "visual section missing");
  assert(html.includes("Behaviour &amp; change map"), "change map missing");
  // The bottom "copy review command" bar is gone for good: mobile reviewers
  // lost most of the viewport to it while scrolling screenshots.
  assert(
    !html.includes("Review actions"),
    "bottom review action panel returned",
  );
  assert(!html.includes("copy-cmd"), "copy-command button returned");
  assert(!html.includes("cmd-out"), "command output panel returned");
  assert(
    !/position\s*:\s*fixed/i.test(html),
    "fixed-position overlay returned to the review page",
  );
  assert(
    !/body\s*\{[^}]*padding-bottom/i.test(html),
    "body keeps padding for the removed bottom bar",
  );
  assert(html.includes('data-mode-btn="slider"'), "slider mode missing");
  assert(html.includes('data-mode-btn="side"'), "side mode missing");
  assert(html.includes('data-mode-btn="diff"'), "diff mode missing");
  assert(html.includes("ms/frame"), "perf frame metric missing");
  assert(html.includes("RSS"), "perf RSS metric missing");
  assert(html.includes("bundle size"), "perf bundle metric missing");
  assert(html.includes("gui.profiles"), "FeatureMap node chip missing");
  assert(html.includes("INV-1"), "invariant summary missing");
  assert(html.includes("gui/src/style.css"), "changed file missing");
  assert(html.includes("30-day"), "expiry notice missing");
  assert(
    html.includes("gh pr checkout 301") &&
      html.includes("deno task verify:ui"),
    "local repro command missing from page",
  );
  // Changed scenarios render expanded; 0% scenarios sit inside <details>.
  const detailsIndex = html.indexOf('<details class="quiet"');
  assert(detailsIndex > 0, "collapsed unchanged section missing");
  assert(
    html.indexOf("Upload · auth") < detailsIndex,
    "changed scenario should render above the collapsed block",
  );
  assert(
    html.indexOf("Overview · idle") > detailsIndex,
    "0% scenario should be collapsed",
  );
  assertEquals(model.changedShots.length, 2);
  assertEquals(model.unchangedShots.length, 1);
});

Deno.test("review page has no fixed bottom bar and keeps the PR link in the header", () => {
  const evidence = uiEvidence();
  const model = buildReviewPageModel({
    evidence,
    featureMap: FEATURE_MAP,
    assets: evidence.review?.assets,
  });
  const html = renderReviewPage(model);
  const mainIndex = html.indexOf("<main>");
  const linkIndex = html.indexOf("GitHub PR ↗");
  assert(linkIndex > 0, "GitHub PR link missing");
  assert(
    linkIndex < mainIndex,
    "GitHub PR link should sit in the header, not at the bottom",
  );
  assert(
    html.includes("@media (max-width:720px) { .topbar { position:static; } }"),
    "mobile header should not stay pinned",
  );

  const pinned = html.replace(
    "</style>",
    ".actionbar{position:fixed;left:0;right:0;bottom:0}</style>",
  );
  assert(
    selfCheckReviewPage(pinned, model).some((error) =>
      error.includes("fixed-position overlay")
    ),
    "re-introduced fixed overlay not detected",
  );

  const padded = html.replace("<style>", "<style>body{padding-bottom:96px}");
  assert(
    selfCheckReviewPage(padded, model).some((error) =>
      error.includes("bottom padding placeholder")
    ),
    "re-introduced bottom padding not detected",
  );
});

Deno.test("review page self-check rejects a broken page", () => {
  const evidence = uiEvidence();
  const model = buildReviewPageModel({
    evidence,
    featureMap: FEATURE_MAP,
    assets: evidence.review?.assets,
  });
  const html = renderReviewPage(model);
  const broken = html.replace('data-mode-btn="diff"', 'data-mode-btnx="diff"');
  const errors = selfCheckReviewPage(broken, model);
  assert(
    errors.some((error) => error.includes("diff mode button")),
    "missing mode not detected",
  );

  const undefinedPage = html.replace(
    "Interactive visual review",
    "Interactive visual review undefined",
  );
  assert(
    selfCheckReviewPage(undefinedPage, model).some((error) =>
      error.includes("undefined")
    ),
    "undefined render not detected",
  );

  const syntaxError = html.replace(
    "function setMode(mode) {",
    "function setMode(mode {{",
  );
  assert(
    selfCheckReviewPage(syntaxError, model).some((error) =>
      error.includes("syntax error")
    ),
    "inline script syntax error not detected",
  );
});

Deno.test("review page renders without screenshots when the visual gate skipped", () => {
  const evidence = buildPrEvidence({
    context: { prNumber: 302, title: "Backend only", headSha: "def302" },
    changedFiles: [{ path: "src/RankTracker.ts", additions: 3, deletions: 1 }],
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: { measured: false, verdict: "not-applicable" },
  });
  const model = buildReviewPageModel({ evidence, featureMap: FEATURE_MAP });
  const html = renderReviewPage(model);
  assertEquals(selfCheckReviewPage(html, model), []);
  assert(html.includes("Visual gate skipped"), "skip reason missing");
  // Unmeasured metrics are hidden, not rendered as a fake `0.00 → 0.00`.
  assert(
    !html.includes("No measured performance sample"),
    "unmeasured performance placeholder must be gone",
  );
  assert(
    !html.includes('id="performance"'),
    "unmeasured performance section must be hidden",
  );
  assertEquals(model.shots.length, 0);
});

function liveNextFixture(): LiveNextEvidence {
  const graphDiff = diffKernelStateGraphs(
    KERNEL_STATE_GRAPH,
    KERNEL_STATE_GRAPH,
  );
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-14T00:00:00.000Z",
    headSha: "abc303def456",
    baseRef: "origin/main",
    baselineAvailable: true,
    observation: {
      status: "unpinned",
      recordedModelSha256: null,
      activeModelSha256: "ab".repeat(32),
      recordedSensorFingerprint: null,
      activeSensorFingerprint: "cd".repeat(32),
      reasons: ["stream has no ObservationHeader"],
    },
    kernel: {
      version: 1,
      traces: 1,
      frames: 20,
      msPerFrame: 0.0063,
      framesPerSecond: 158000,
      baselineMsPerFrame: 0.0185,
      baselineFramesPerSecond: 54000,
      speedup: 2.94,
    },
    stateGraph: {
      current: KERNEL_STATE_GRAPH,
      baseline: KERNEL_STATE_GRAPH,
      diff: graphDiff,
    },
    traces: [{
      id: "plain-assist",
      mode: "assist",
      frames: 20,
      baselineAvailable: true,
      identical: false,
      events: { baseline: 1, current: 2 },
      added: [],
      removed: [],
      moved: [],
      eventsAll: [{
        type: "assist",
        t: 10.8,
        emittedAt: 11.0,
        key: "assist:10.800:0.500:0.300",
        detail: { votes: 4 },
      }],
      stateDivergences: 1,
      input: [{
        t: 10.8,
        active: 1,
        scene: "playfield",
        map: 0,
        hud: 1,
        menu: 0,
        finish: 0,
        result: 0,
        death: 0,
        respawn: 0,
        timer: 80,
        feedRows: 0,
        feedCards: 0,
        assists: 1,
        slots: "ATTT",
      }],
      baselineTrack: [{
        t: 10.8,
        screen: "live",
        scene: "playfield",
        playfield: 10.8,
        session: true,
      }],
      currentTrack: [{
        t: 10.8,
        screen: "live",
        scene: "playfield",
        playfield: 10.8,
        session: true,
      }],
      transitions: [{
        t: 10.8,
        machine: "assist",
        from: "episode_pending",
        to: "assist_emitted",
        reason: "enemy death 1 inside ±pair window",
      }],
      timing: { ms: 0.12, msPerFrame: 0.006, framesPerSecond: 166666 },
      baselineTiming: { ms: 0.37, msPerFrame: 0.0185, framesPerSecond: 54054 },
    }],
    fuzz: {
      version: 1,
      seed: 20261214,
      streams: 1200,
      frames: 138290,
      passed: 1200,
      failed: 0,
      categories: {
        "dropped-frames": { streams: 150, frames: 17000 },
        "blackout": { streams: 150, frames: 17000 },
        "duplicate-timestamps": { streams: 150, frames: 17000 },
        "single-frame-noise": { streams: 150, frames: 17000 },
        "fast-scene-switch": { streams: 150, frames: 17000 },
        "resolution-scale": { streams: 150, frames: 17000 },
        "out-of-order-jitter": { streams: 150, frames: 17000 },
        "badge-flicker": { streams: 150, frames: 17000 },
      },
      invariants: [{
        id: "no-exception",
        checks: 1200,
        failures: 0,
      }],
      failures: [],
      timing: { ms: 360, msPerFrame: 0.0026, framesPerSecond: 384000 },
    },
    invariants: [{
      id: "KERNEL-FUZZ",
      label: "1,000+ adversarial streams",
      status: "pass",
      detail: "1200/1200 streams · 138290 frames",
    }],
    ab: {
      available: false,
      metrics: {},
      blocks: 0,
      note: "no ab-eval evidence mounted",
    },
  };
}

Deno.test("non-UI PR hides pixel-identical GUI captures", () => {
  const evidence = noiseEvidence(0, 0.0015);
  const model = buildReviewPageModel({ evidence, featureMap: FEATURE_MAP });
  assertEquals(model.shotsHidden, true);
  assertEquals(model.shots.length, 0);
  assertEquals(model.changedShots.length, 0);
  assertEquals(model.shotsTotal, 1);
  const html = renderReviewPage(model);
  assertEquals(selfCheckReviewPage(html, model), []);
  assert(html.includes("GUI screenshot(s) hidden"), "hidden notice missing");
  assert(!html.includes('data-shot-card="'), "screenshot card rendered");
});

Deno.test("live_next PR renders the workbench and real kernel throughput", () => {
  const evidence = buildPrEvidence({
    context: {
      prNumber: 303,
      title: "Pure kernel",
      headSha: "abc303def456",
      baseBranch: "main",
    },
    changedFiles: [
      {
        path: "video-analyzer/live_next/kernel/kernel.ts",
        additions: 40,
        deletions: 2,
      },
      { path: "verify/review-page.ts", additions: 10, deletions: 1 },
    ],
    featureMap: FEATURE_MAP,
    checks: GREEN_CHECKS,
    performance: FLAT_PERF,
    liveNext: liveNextFixture(),
  });
  const model = buildReviewPageModel({ evidence, featureMap: FEATURE_MAP });
  assertEquals(model.liveNextTouched, true);
  assertEquals(model.perf.source, "live-next");
  assert(
    model.perf.rows.every((row) => row.source === "live-next"),
    "kernel measurements must replace the HMR probe",
  );
  const html = renderReviewPage(model);
  assertEquals(selfCheckReviewPage(html, model), []);
  for (
    const panel of [
      "live-next-state-chart",
      "live-next-trace",
      "live-next-fuzz",
    ]
  ) {
    assert(html.includes(`data-panel="${panel}"`), `${panel} missing`);
  }
  assert(html.includes('class="ln-graph"'), "state chart SVG missing");
  assert(html.includes("data-tick"), "trace ticks missing");
  assert(html.includes("KERNEL-FUZZ"), "fuzz invariant missing");
  assert(
    html.includes("Observation freshness: unpinned"),
    "observation freshness missing from the kernel card",
  );
  assert(
    !html.includes('metric-value">0.00 <span class="arrow">→</span> 0.00'),
    "fake 0.00 → 0.00 returned",
  );
});

function matchingTraces(): LiveNextEvidence {
  const e = liveNextFixture();
  const same = {
    ...e.traces[0],
    identical: true,
    events: { baseline: 1, current: 1 },
    stateDivergences: 0,
  };
  e.traces = [
    {
      ...same,
      id: "idle",
      eventsAll: [],
      events: { baseline: 0, current: 0 },
      input: [],
    },
    same,
    { ...same, id: "another-match" },
  ];
  return e;
}

Deno.test("matching traces keep one inspectable timeline without reporting a change", () => {
  const e = matchingTraces();
  const html = renderLiveNextWorkbench(e);
  assertEquals(html.match(/data-timeline /g)?.length, 1);
  assert(html.includes('data-trace-id="plain-assist"'));
  assert(html.includes('data-kind="common"'));
  assert(html.includes("0 changed · 3 identical"));
  assert(!html.includes("behaviour changed"));
  e.traces.unshift({ ...liveNextFixture().traces[0], id: "changed" });
  const mixed = renderLiveNextWorkbench(e);
  assertEquals(mixed.match(/data-timeline /g)?.length, 1);
  assert(mixed.includes('data-trace-id="changed"'));
  assert(mixed.includes("1 changed · 3 identical"));
});

Deno.test("matching traces use sensor evidence only when there are no kernel events", () => {
  const e = matchingTraces();
  const [idle, match] = e.traces;
  const feed = {
    ...idle,
    id: "feed-only",
    input: [{ ...match.input[0], assists: 0, feedRows: 1 }],
  };
  e.traces = [idle, feed, match];
  assert(renderLiveNextWorkbench(e).includes('data-trace-id="plain-assist"'));
  e.traces = [idle, feed];
  const html = renderLiveNextWorkbench(e);
  assert(html.includes('data-trace-id="feed-only"'));
  assert(html.includes('data-kind="input-feed"'));
  e.traces = [idle];
  assert(!renderLiveNextWorkbench(e).includes("data-tick"));
});

Deno.test("local repro command is the documented one-liner", () => {
  assertEquals(
    localReproCommand(123),
    "gh pr checkout 123 && deno task verify:ui",
  );
  assertEquals(LOCAL_REPRO_COMMAND.includes("<PR>"), true);
  if (LOCAL_REPRO_COMMAND.length === 0) fail("empty command");
});

const ONE_PIXEL_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (chunk) => chunk.charCodeAt(0),
);

const chrome = await findChromiumBinary();

Deno.test({
  name: "review page runs in Chromium with zero console errors",
  ignore: !chrome,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "s3si-review-page-" });
    try {
      await Deno.mkdir(join(dir, "assets"), { recursive: true });
      for (
        const name of ["auth-before.png", "auth-after.png", "auth-diff.png"]
      ) {
        await Deno.writeFile(join(dir, "assets", name), ONE_PIXEL_PNG);
      }
      const evidence = uiEvidence();
      const model = buildReviewPageModel({
        evidence,
        featureMap: FEATURE_MAP,
        assets: {
          "gui.upload.auth:before": "assets/auth-before.png",
          "gui.upload.auth:after": "assets/auth-after.png",
          "gui.upload.auth:diff": "assets/auth-diff.png",
        },
        pageUrl: PREVIEW.url,
      });
      const html = renderReviewPage(model);
      assertEquals(selfCheckReviewPage(html, model), []);
      const htmlPath = join(dir, "index.html");
      await Deno.writeTextFile(htmlPath, html);

      const result = await runPreviewRuntimeCheck(htmlPath, {
        executablePath: chrome ?? undefined,
      });
      assertEquals(result.errors, []);
      assertEquals(result.consoleErrors, []);
      assertEquals(result.pageErrors, []);
      assert(result.checks.includes("no-console-errors"));
      assert(result.checks.includes("slider-drag"));
      assert(result.checks.includes("mobile-no-bottom-overlay"));
      assert(result.checks.includes("mobile-header-scrolls-away"));
      assert(result.checks.includes("mobile-no-bottom-placeholder"));
      assert(result.checks.includes("mobile-scroll-to-footer"));
      assert(result.checks.includes("mode:side"));
      assert(result.checks.includes("mode:diff"));

      const identicalPage = renderReviewPage({
        ...model,
        liveNext: matchingTraces(),
      });
      await Deno.writeTextFile(htmlPath, identicalPage);
      const matching = await runPreviewRuntimeCheck(htmlPath, {
        executablePath: chrome ?? undefined,
      });
      assertEquals(matching.errors, []);
      assert(matching.checks.includes("live-next-tick-detail"));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("republishing from an artifact reuses page-local PNGs", async () => {
  const { copyAssets } = await import("../scripts/r2-preview.ts");
  const dir = await Deno.makeTempDir({ prefix: "s3si-assets-" });
  try {
    // The evidence records absolute paths from the producing runner, which do
    // not exist here; the PNGs were downloaded next to the page instead.
    const evidence = uiEvidence();
    evidence.screenshots = evidence.screenshots.map((shot) => ({
      ...shot,
      beforePath: "/nonexistent/runner/root/shots/before.png",
      afterPath: "/nonexistent/runner/root/shots/after.png",
      diffPath: undefined,
    }));
    const assetsDir = join(dir, "assets");
    await Deno.mkdir(assetsDir, { recursive: true });
    for (const shot of evidence.screenshots) {
      for (const kind of ["before", "after"]) {
        await Deno.writeFile(
          join(assetsDir, shotAssetName(shot.scenarioId, kind)),
          ONE_PIXEL_PNG,
        );
      }
    }
    const result = await copyAssets(evidence, assetsDir);
    assertEquals(result.warnings, []);
    assertEquals(result.assets.length, evidence.screenshots.length * 2);
    assertEquals(
      result.localUrls["gui.upload.auth:before"],
      "assets/gui.upload.auth-before.png",
    );

    // A scenario with neither a source file nor a downloaded copy is reported,
    // not silently dropped.
    const missing = await copyAssets({
      ...evidence,
      screenshots: [{
        scenarioId: "gui.gone",
        title: "Gone",
        status: "fail",
        beforePath: "/nowhere/before.png",
        afterPath: "/nowhere/after.png",
      }],
    }, join(dir, "empty"));
    assertEquals(missing.assets.length, 0);
    assertEquals(missing.warnings.length, 2);

    // A non-UI PR (or an all-zero UI run) uploads no images at all.
    const hidden = await copyAssets(
      noiseEvidence(0, 0.0015),
      join(dir, "hidden"),
    );
    assertEquals(hidden.assets.length, 0);
    assertEquals(hidden.warnings.length, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
