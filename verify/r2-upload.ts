/**
 * Minimal Cloudflare R2 publisher for PR previews.
 *
 * Uses the Cloudflare REST object endpoint (Bearer token + native fetch), so CI
 * needs no S3 SigV4 implementation, no wrangler install and no extra deps:
 *
 *   PUT /accounts/{account_id}/r2/buckets/{bucket}/objects/{key}
 *
 * The bucket is public-read through its `r2.dev` domain, and its lifecycle
 * rule deletes every object 30 days after creation. Nothing is committed to
 * git; the only artefacts live in `artifacts/` and on R2.
 */
import { addDays, PREVIEW_RETENTION_DAYS, shortSha } from "./review-shared.ts";

export interface R2Config {
  accountId: string;
  bucket: string;
  publicBaseUrl: string;
  apiToken: string;
}

export interface R2EnvLike {
  (key: string): string | undefined;
}

export const R2_REQUIRED_ENV = [
  "R2_ACCOUNT_ID",
  "R2_BUCKET",
  "R2_PUBLIC_BASE_URL",
  "CLOUDFLARE_API_TOKEN",
] as const;

export interface R2ConfigResult {
  config: R2Config | null;
  missing: string[];
}

function clean(value: string | undefined): string {
  return (value ?? "").trim();
}

export function readR2Config(env: R2EnvLike): R2ConfigResult {
  const values: Record<string, string> = {
    R2_ACCOUNT_ID: clean(env("R2_ACCOUNT_ID")),
    R2_BUCKET: clean(env("R2_BUCKET")),
    R2_PUBLIC_BASE_URL: clean(env("R2_PUBLIC_BASE_URL")),
    CLOUDFLARE_API_TOKEN: clean(env("CLOUDFLARE_API_TOKEN")),
  };
  const missing = R2_REQUIRED_ENV.filter((key) => !values[key]);
  if (missing.length > 0) return { config: null, missing };
  return {
    config: {
      accountId: values.R2_ACCOUNT_ID,
      bucket: values.R2_BUCKET,
      publicBaseUrl: values.R2_PUBLIC_BASE_URL.replace(/\/+$/, ""),
      apiToken: values.CLOUDFLARE_API_TOKEN,
    },
    missing: [],
  };
}

export function contentTypeFor(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

export function encodeObjectKey(key: string): string {
  return key.split("/").map((part) => encodeURIComponent(part)).join("/");
}

export interface UploadRequest {
  key: string;
  body: Uint8Array;
  contentType?: string;
}

export interface UploadedObject {
  key: string;
  url: string;
  bytes: number;
  contentType: string;
}

export interface R2ClientOptions {
  fetchImpl?: typeof fetch;
  apiBase?: string;
  retries?: number;
}

export class R2Client {
  private readonly config: R2Config;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly retries: number;

  constructor(config: R2Config, options: R2ClientOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = options.apiBase ??
      "https://api.cloudflare.com/client/v4";
    this.retries = options.retries ?? 2;
  }

  url(key: string): string {
    return `${this.config.publicBaseUrl}/${encodeObjectKey(key)}`;
  }

  private endpoint(key: string): string {
    return `${this.apiBase}/accounts/${
      encodeURIComponent(this.config.accountId)
    }/r2/buckets/${encodeURIComponent(this.config.bucket)}/objects/${
      encodeObjectKey(key)
    }`;
  }

  async put(request: UploadRequest): Promise<UploadedObject> {
    const contentType = request.contentType ?? contentTypeFor(request.key);
    let lastError = "upload failed";
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const response = await this.fetchImpl(this.endpoint(request.key), {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${this.config.apiToken}`,
          "Content-Type": contentType,
        },
        body: new Blob([request.body as BlobPart], { type: contentType }),
      });
      if (response.ok) {
        return {
          key: request.key,
          url: this.url(request.key),
          bytes: request.body.byteLength,
          contentType,
        };
      }
      const text = (await response.text()).slice(0, 300);
      lastError = `HTTP ${response.status} for ${request.key}: ${text}`;
      if (response.status < 500) break;
    }
    throw new Error(lastError);
  }
}

export function previewPrefix(
  prNumber: number | undefined,
  headSha: string,
): string {
  const pr = prNumber !== undefined ? `pr-${prNumber}` : "pr-local";
  return `${pr}/${shortSha(headSha, 12)}`;
}

export function previewExpiry(generatedAt: string): string {
  return addDays(generatedAt, PREVIEW_RETENTION_DAYS);
}

export function publicUrl(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${encodeObjectKey(key)}`;
}

export interface PreviewUploadPlan {
  prefix: string;
  expiresAt: string;
  files: UploadRequest[];
  /** `<scenarioId>:<kind>` -> object key, used to rewrite the HTML. */
  assetKeys: Record<string, string>;
  pageKey: string;
  evidenceKey: string;
}

/**
 * Pure planning step: given the rendered page, its PNG sidecars and the
 * evidence bundle, work out every object key before a single byte is sent.
 */
export function planPreviewUpload(input: {
  prNumber?: number;
  headSha: string;
  generatedAt: string;
  html: Uint8Array;
  evidence: Uint8Array;
  assets: Array<
    { scenarioId: string; kind: string; name: string; bytes: Uint8Array }
  >;
}): PreviewUploadPlan {
  const prefix = previewPrefix(input.prNumber, input.headSha);
  const assetKeys: Record<string, string> = {};
  const files: UploadRequest[] = [];
  for (const asset of input.assets) {
    const key = `${prefix}/assets/${asset.name}`;
    assetKeys[`${asset.scenarioId}:${asset.kind}`] = key;
    files.push({ key, body: asset.bytes, contentType: "image/png" });
  }
  const pageKey = `${prefix}/index.html`;
  const evidenceKey = `${prefix}/evidence.json`;
  files.push({
    key: pageKey,
    body: input.html,
    contentType: "text/html; charset=utf-8",
  });
  files.push({
    key: evidenceKey,
    body: input.evidence,
    contentType: "application/json; charset=utf-8",
  });
  return {
    prefix,
    expiresAt: previewExpiry(input.generatedAt),
    files,
    assetKeys,
    pageKey,
    evidenceKey,
  };
}

export interface PublishResult {
  uploaded: boolean;
  reason?: string;
  pageUrl?: string;
  expiresAt?: string;
  bucket?: string;
  prefix?: string;
  assets?: Record<string, string>;
  objects?: Array<{ key: string; url: string; bytes: number }>;
  totalBytes?: number;
}

export interface PublishOptions {
  env?: R2EnvLike;
  dryRun?: boolean;
  generatedAt?: string;
  fetchImpl?: typeof fetch;
  verifyPublic?: boolean;
}

/**
 * Publish a preview. Missing credentials are a soft failure: the caller keeps
 * the local artifact and falls back to a text-only PR comment, so fork PRs and
 * laptop runs never turn CI red.
 */
export async function publishPreview(input: {
  prNumber?: number;
  headSha: string;
  generatedAt: string;
  html: Uint8Array;
  evidence: Uint8Array;
  assets: Array<
    { scenarioId: string; kind: string; name: string; bytes: Uint8Array }
  >;
}, options: PublishOptions = {}): Promise<PublishResult> {
  const env = options.env ?? ((key) => Deno.env.get(key));
  const { config, missing } = readR2Config(env);
  if (!config) {
    return {
      uploaded: false,
      reason: `missing R2 configuration: ${missing.join(", ")}`,
    };
  }
  if (options.dryRun) {
    return {
      uploaded: false,
      reason: "dry run",
      bucket: config.bucket,
      pageUrl: undefined,
    };
  }

  const generatedAt = options.generatedAt ?? input.generatedAt;
  const plan = planPreviewUpload({ ...input, generatedAt });
  const client = new R2Client(config, { fetchImpl: options.fetchImpl });
  const objects: Array<{ key: string; url: string; bytes: number }> = [];
  for (const file of plan.files) {
    const result = await client.put(file);
    objects.push({
      key: result.key,
      url: result.url,
      bytes: result.bytes,
    });
  }

  const assets: Record<string, string> = {};
  for (const [slot, key] of Object.entries(plan.assetKeys)) {
    assets[slot] = client.url(key);
  }
  const pageUrl = client.url(plan.pageKey);

  if (options.verifyPublic) {
    try {
      const head = await (options.fetchImpl ?? fetch)(pageUrl, {
        method: "HEAD",
      });
      if (!head.ok) {
        return {
          uploaded: true,
          reason: `uploaded but public HEAD returned ${head.status}`,
          pageUrl,
          expiresAt: plan.expiresAt,
          bucket: config.bucket,
          prefix: plan.prefix,
          assets,
          objects,
        };
      }
    } catch (err) {
      return {
        uploaded: true,
        reason: `uploaded but public HEAD failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        pageUrl,
        expiresAt: plan.expiresAt,
        bucket: config.bucket,
        prefix: plan.prefix,
        assets,
        objects,
      };
    }
  }

  return {
    uploaded: true,
    pageUrl,
    expiresAt: plan.expiresAt,
    bucket: config.bucket,
    prefix: plan.prefix,
    assets,
    objects,
    totalBytes: objects.reduce((sum, obj) => sum + obj.bytes, 0),
  };
}
