/**
 * `deno task preview:r2` — build the single-PR interactive review page, upload
 * it (plus before/after/diff PNGs and the evidence JSON) to the throwaway
 * `s3si-pr-previews` R2 bucket under `pr-<num>/<short-sha>/`, and attach the
 * public URL to `artifacts/pr-evidence.json`.
 *
 * No git pollution: everything lands in `artifacts/` (uploaded as a CI
 * artifact) or on R2, where a 30-day lifecycle rule deletes it.
 *
 * Missing credentials (fork PRs, laptops) degrade to a local HTML build with
 * relative image paths; the PR comment then falls back to text evidence.
 */
import { dirname, join, resolve } from "node:path";
import type { EvidencePreview, PrEvidence } from "../verify/pr-evidence.ts";
import {
  buildReviewPageModel,
  renderReviewPage,
  selfCheckReviewPage,
  shotAssetName,
} from "../verify/review-page.ts";
import {
  planPreviewUpload,
  previewExpiry,
  previewPrefix,
  publicUrl,
  publishPreview,
  readR2Config,
} from "../verify/r2-upload.ts";
import { loadFeatureMap } from "../verify/worktree.ts";

interface Args {
  evidence: string;
  outDir: string;
  manifest: string;
  dryRun: boolean;
  verifyPublic: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    evidence: "artifacts/pr-evidence.json",
    outDir: "artifacts/pr-review-page",
    manifest: "artifacts/r2-preview.json",
    dryRun: false,
    verifyPublic: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--evidence":
        args.evidence = argv[++i];
        break;
      case "--out-dir":
        args.outDir = argv[++i];
        break;
      case "--manifest":
        args.manifest = argv[++i];
        break;
      case "--dry-run":
      case "--no-upload":
        args.dryRun = true;
        break;
      case "--no-verify-public":
        args.verifyPublic = false;
        break;
      case "--json":
        args.json = true;
        break;
      case "--help":
      case "-h":
        console.log(`R2 PR preview publisher

Usage:
  deno task preview:r2 [options]

Options:
  --evidence <path>  Evidence bundle (default: artifacts/pr-evidence.json)
  --out-dir <dir>    Local page output (default: artifacts/pr-review-page)
  --manifest <path>  Publish manifest (default: artifacts/r2-preview.json)
  --dry-run          Build the page and plan uploads, never call the network
  --no-verify-public Skip the public HEAD check after upload
  --json             Print the manifest to stdout

Environment (all optional; missing keys = degrade to artifact-only):
  R2_ACCOUNT_ID  R2_BUCKET  R2_PUBLIC_BASE_URL  CLOUDFLARE_API_TOKEN`);
        Deno.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  return args;
}

interface Manifest {
  schemaVersion: number;
  generatedAt: string;
  prNumber?: number;
  headSha: string;
  uploaded: boolean;
  reason?: string;
  bucket?: string;
  prefix?: string;
  pageUrl?: string;
  expiresAt: string;
  localPage: string;
  assets: Record<string, string>;
  objects: Array<{ key: string; url: string; bytes: number }>;
  totalBytes?: number;
  selfCheck: string[];
}

const ASSET_KINDS = ["before", "after", "diff"] as const;

export async function copyAssets(
  evidence: PrEvidence,
  assetsDir: string,
): Promise<{
  assets: Array<{
    scenarioId: string;
    kind: string;
    name: string;
    path: string;
    bytes: Uint8Array;
  }>;
  localUrls: Record<string, string>;
  warnings: string[];
}> {
  const assets: Array<{
    scenarioId: string;
    kind: string;
    name: string;
    path: string;
    bytes: Uint8Array;
  }> = [];
  const localUrls: Record<string, string> = {};
  const warnings: string[] = [];
  // If the page will hide the captures (non-UI PR or every shot 0.000%), do
  // not upload 60+ unused PNGs.  The reviewer gets the compact summary and the
  // Actions artifact; R2 only stores visuals someone can actually see.
  const anyChanged = evidence.screenshots.some((shot) =>
    shot.status === "fail" || (shot.afterPath && !shot.beforePath) ||
    (shot.diffRatio ?? 0) > 0
  );
  if (!evidence.changes.touchesUi || !anyChanged) {
    return { assets, localUrls, warnings };
  }
  await Deno.mkdir(assetsDir, { recursive: true });
  for (const shot of evidence.screenshots) {
    const sources: Record<(typeof ASSET_KINDS)[number], string | undefined> = {
      before: shot.beforePath,
      after: shot.afterPath,
      diff: shot.diffPath,
    };
    for (const kind of ASSET_KINDS) {
      const source = sources[kind];
      if (!source) continue;
      const name = shotAssetName(shot.scenarioId, kind);
      const dest = join(assetsDir, name);
      try {
        let bytes: Uint8Array | null = null;
        try {
          bytes = await Deno.readFile(source);
        } catch {
          // Re-publishing from a downloaded artifact: the evidence records
          // absolute paths from the producing runner, but the PNGs already sit
          // next to this page (uploaded as `pr-evidence`).
          bytes = await Deno.readFile(dest).catch(() => null);
        }
        if (!bytes) throw new Error(`not found: ${source}`);
        await Deno.writeFile(dest, bytes);
        assets.push({
          scenarioId: shot.scenarioId,
          kind,
          name,
          path: dest,
          bytes,
        });
        localUrls[`${shot.scenarioId}:${kind}`] = `assets/${name}`;
      } catch (err) {
        warnings.push(
          `missing ${kind} image for ${shot.scenarioId} (${source}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }
  return { assets, localUrls, warnings };
}

async function main(argv: string[] = Deno.args): Promise<void> {
  const args = parseArgs(argv);
  const evidencePath = resolve(args.evidence);
  const evidence = JSON.parse(
    await Deno.readTextFile(evidencePath),
  ) as PrEvidence;
  const featureMap = await loadFeatureMap().catch(() => undefined);
  const outDir = resolve(args.outDir);
  const assetsDir = join(outDir, "assets");
  await Deno.mkdir(outDir, { recursive: true });

  const { assets, localUrls, warnings } = await copyAssets(
    evidence,
    assetsDir,
  );
  for (const warning of warnings) console.error(`warning: ${warning}`);

  const headSha = evidence.context.headSha;
  const prNumber = evidence.context.prNumber;
  const generatedAt = evidence.generatedAt;
  const expiresAt = previewExpiry(generatedAt);
  const { config, missing } = readR2Config((key) => Deno.env.get(key));

  let publishPrefix = previewPrefix(prNumber, headSha);
  let pageUrl: string | undefined;
  let publicAssets: Record<string, string> = {};
  if (config) {
    const plan = planPreviewUpload({
      prNumber,
      headSha,
      generatedAt,
      html: new Uint8Array(),
      evidence: new Uint8Array(),
      assets: assets.map((asset) => ({
        scenarioId: asset.scenarioId,
        kind: asset.kind,
        name: asset.name,
        bytes: new Uint8Array(),
      })),
    });
    publishPrefix = plan.prefix;
    pageUrl = publicUrl(config.publicBaseUrl, plan.pageKey);
    publicAssets = Object.fromEntries(
      Object.entries(plan.assetKeys).map(([slot, key]) => [
        slot,
        publicUrl(config.publicBaseUrl, key),
      ]),
    );
  }

  // Local build first: it must be self-consistent even when R2 is unavailable.
  const localModel = buildReviewPageModel({
    evidence,
    featureMap,
    assets: localUrls,
    expiresAt,
    generatedAt,
  });
  const localHtml = renderReviewPage(localModel);
  const localErrors = selfCheckReviewPage(localHtml, localModel);
  const localPage = join(outDir, "index.html");
  await Deno.writeTextFile(localPage, localHtml);
  if (localErrors.length > 0) {
    console.error("review page self-check failed:");
    for (const error of localErrors) console.error(`  - ${error}`);
    Deno.exit(1);
  }
  console.log(
    `review page: ${localPage} (${
      (localHtml.length / 1024).toFixed(1)
    } KB, ${assets.length} image(s), self-check OK)`,
  );

  // Public build: same data, absolute R2 URLs so the uploaded page and the PR
  // comment images resolve outside the artifact directory.
  let uploadedHtml = localHtml;
  let finalModel = localModel;
  if (pageUrl) {
    finalModel = buildReviewPageModel({
      evidence,
      featureMap,
      assets: publicAssets,
      pageUrl,
      expiresAt,
      generatedAt,
    });
    uploadedHtml = renderReviewPage(finalModel);
    const publicErrors = selfCheckReviewPage(uploadedHtml, finalModel);
    if (publicErrors.length > 0) {
      console.error("public review page self-check failed:");
      for (const error of publicErrors) console.error(`  - ${error}`);
      Deno.exit(1);
    }
    await Deno.writeTextFile(localPage, uploadedHtml);
  }

  const encoder = new TextEncoder();
  const result = await publishPreview({
    prNumber,
    headSha,
    generatedAt,
    html: encoder.encode(uploadedHtml),
    evidence: encoder.encode(JSON.stringify(evidence, null, 2) + "\n"),
    assets,
  }, {
    dryRun: args.dryRun,
    verifyPublic: args.verifyPublic,
    generatedAt,
  });

  const manifest: Manifest = {
    schemaVersion: 1,
    generatedAt,
    prNumber,
    headSha,
    uploaded: result.uploaded,
    reason: result.reason,
    bucket: result.bucket,
    prefix: result.prefix ?? publishPrefix,
    pageUrl: result.pageUrl,
    expiresAt: result.expiresAt ?? expiresAt,
    localPage,
    assets: result.assets ?? {},
    objects: result.objects ?? [],
    totalBytes: result.totalBytes,
    selfCheck: localErrors,
  };
  const manifestPath = resolve(args.manifest);
  await Deno.mkdir(dirname(manifestPath), { recursive: true });
  await Deno.writeTextFile(
    manifestPath,
    JSON.stringify(manifest, null, 2) + "\n",
  );

  if (result.uploaded && result.pageUrl) {
    const review: EvidencePreview = {
      url: result.pageUrl,
      expiresAt: manifest.expiresAt,
      bucket: result.bucket,
      assets: result.assets,
      generatedBy: "preview:r2",
    };
    evidence.review = review;
    await Deno.writeTextFile(
      evidencePath,
      JSON.stringify(evidence, null, 2) + "\n",
    );
    // The batch hub reads the per-PR copy first; keep it in sync so the hub
    // shows the same "open interactive review page" link.
    if (prNumber !== undefined) {
      const perPr = join(
        dirname(evidencePath),
        "pr-evidence",
        `pr-${prNumber}.json`,
      );
      try {
        await Deno.writeTextFile(
          perPr,
          JSON.stringify(evidence, null, 2) + "\n",
        );
      } catch {
        // per-PR copy is optional
      }
    }
    console.log("=== R2 PR preview published ===");
    console.log(`Page:    ${result.pageUrl}`);
    console.log(
      `Objects: ${manifest.objects.length} (${
        ((manifest.totalBytes ?? 0) / 1024).toFixed(1)
      } KB) under ${manifest.prefix}`,
    );
    console.log(`Expires: ${manifest.expiresAt} (30-day lifecycle rule)`);
    if (result.reason) console.log(`Note:    ${result.reason}`);
  } else {
    console.log("=== R2 PR preview not published ===");
    console.log(`Reason:  ${result.reason ?? "unknown"}`);
    if (missing.length > 0) {
      console.log(
        `Missing: ${
          missing.join(", ")
        } — falling back to the Actions artifact + text comment.`,
      );
    }
    console.log(`Local:   ${localPage}`);
  }
  console.log(`Manifest: ${manifestPath}`);
  if (args.json) console.log(JSON.stringify(manifest, null, 2));
}

if (import.meta.main) {
  await main();
}
