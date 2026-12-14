/**
 * GitHub PR cross-machine evidence bus.
 *
 * Remote machines (SpaceTB for training, SpaceI5-950 for the 13-disc ground
 * truth AB) cannot reach each other and are not part of this repo's CI. They
 * publish here instead, and the PR gate reads the same markers:
 *
 *   # after a 13-disc AB on SpaceI5-950
 *   deno task evidence:publish --pr 167 --kind ab-eval --machine SpaceI5-950 \
 *     --verdict pass --model-sha256 <sha256> --metric macro_f1=0.931 \
 *     --metric discs=13
 *
 *   # CI / local gate: exit 1 unless the current head carries the proof it needs
 *   deno task evidence:verify --pr 167 --files-from artifacts/pr-evidence.json \
 *     --human-approval --out artifacts/proof-gate.json
 *
 * Publishing is idempotent per (kind, machine): a second run rewrites that
 * comment instead of stacking another one on the timeline. Verification is
 * fail-closed: stale `head_sha`, unknown/missing fields and `verdict: fail`
 * never satisfy a required kind.
 */
import { dirname } from "node:path";
import {
  type BusArgs,
  filesFromEvidenceBundle,
  parseBusArgs,
  planPublish,
} from "../verify/proof/bus.ts";
import {
  type EvidenceComment,
  renderEvidenceComment,
} from "../verify/proof/evidence.ts";
import {
  describeProofGate,
  evaluateProofGate,
  type ProofGate,
} from "../verify/proof/gate.ts";

export class GhError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GhError";
  }
}

function ghEnv(): Record<string, string> {
  return {
    GH_PAGER: "cat",
    GH_PROMPT_DISABLED: "1",
    NO_COLOR: "1",
  };
}

export async function gh(args: string[]): Promise<string> {
  const command = new Deno.Command("gh", {
    args,
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
    env: ghEnv(),
  });
  const result = await command.output();
  const out = new TextDecoder().decode(result.stdout);
  const err = new TextDecoder().decode(result.stderr);
  if (!result.success) {
    throw new GhError(
      `gh ${args.slice(0, 4).join(" ")} failed: ${
        err.trim().split("\n").slice(-3).join(" ") || `exit ${result.code}`
      }`,
    );
  }
  return out;
}

async function ghWithBody(
  args: string[],
  body: string,
): Promise<string> {
  const file = await Deno.makeTempFile({ suffix: ".md" });
  try {
    await Deno.writeTextFile(file, body);
    return await gh([...args, "-F", `body=@${file}`]);
  } finally {
    await Deno.remove(file).catch(() => {});
  }
}

export async function resolveRepo(explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const value = (await gh([
    "repo",
    "view",
    "--json",
    "nameWithOwner",
    "--jq",
    ".nameWithOwner",
  ])).trim();
  if (!value) throw new GhError("could not resolve the repository from gh");
  return value;
}

export async function resolveHead(
  pr: number,
  repo: string,
  explicit?: string,
): Promise<string> {
  if (explicit) return explicit.trim().toLowerCase();
  const value = (await gh([
    "pr",
    "view",
    String(pr),
    "--repo",
    repo,
    "--json",
    "headRefOid",
    "--jq",
    ".headRefOid",
  ])).trim();
  if (!/^[0-9a-f]{7,40}$/i.test(value)) {
    throw new GhError(`unexpected head sha from gh: ${JSON.stringify(value)}`);
  }
  return value.toLowerCase();
}

export async function listComments(
  pr: number,
  repo: string,
): Promise<EvidenceComment[]> {
  const raw = await gh([
    "api",
    "--paginate",
    `repos/${repo}/issues/${pr}/comments`,
    "--jq",
    ".[] | {id: .id, body: .body}",
  ]);
  const comments: EvidenceComment[] = [];
  for (const line of raw.split("\n")) {
    const text = line.trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as { id?: number; body?: string };
      if (typeof parsed.body === "string") {
        comments.push({ id: parsed.id, body: parsed.body });
      }
    } catch {
      // A malformed page is ignored rather than trusted.
    }
  }
  return comments;
}

async function reviewDecision(pr: number, repo: string): Promise<string> {
  const value = (await gh([
    "pr",
    "view",
    String(pr),
    "--repo",
    repo,
    "--json",
    "reviewDecision",
    "--jq",
    ".reviewDecision",
  ])).trim();
  return value.toUpperCase();
}

async function prFiles(pr: number, repo: string): Promise<string[]> {
  const raw = await gh([
    "api",
    "--paginate",
    `repos/${repo}/pulls/${pr}/files`,
    "--jq",
    ".[].filename",
  ]);
  return raw.split("\n").map((line) => line.trim()).filter(Boolean);
}

function reportPublish(
  plan: ReturnType<typeof planPublish>,
  body: string,
  args: BusArgs,
): void {
  if (args.command !== "publish") return;
  if (args.json) {
    console.log(JSON.stringify(
      {
        action: plan.action,
        commentId: plan.commentId,
        block: plan.block,
      },
      null,
      2,
    ));
    return;
  }
  console.log("=== s3si evidence bus ===");
  console.log(
    `PR:        #${args.pr} (${args.repo ?? "current repo"})`,
  );
  console.log(`Kind:      ${plan.block.kind}`);
  console.log(`Machine:   ${plan.block.machine}`);
  console.log(`Head:      ${plan.block.head_sha}`);
  console.log(`Verdict:   ${plan.block.verdict}`);
  if (plan.block.model_sha256) {
    console.log(`Artifact:  ${plan.block.model_sha256}`);
  }
  const metrics = Object.entries(plan.block.metrics);
  if (metrics.length > 0) {
    console.log(
      `Metrics:   ${
        metrics.map(([key, value]) => `${key}=${value}`).join(" ")
      }`,
    );
  }
  console.log(
    `Action:    ${plan.action}${
      plan.commentId ? ` comment ${plan.commentId}` : ""
    }${args.dryRun ? " (dry run)" : ""}`,
  );
  if (args.dryRun) {
    console.log("");
    console.log(body);
  }
}

function reportVerify(gate: ProofGate, strict: boolean): void {
  console.log("=== s3si proof gate ===");
  console.log(`Head:     ${gate.headSha}`);
  console.log(`Boundary: ${gate.boundary}`);
  console.log(
    `Required: ${gate.required.join(", ") || "(none)"}`,
  );
  console.log(`State:    ${gate.state} — ${describeProofGate(gate)}`);
  for (const status of gate.evidence) {
    console.log(
      `  [${status.state.toUpperCase()}] ${status.kind}: ${status.detail}`,
    );
  }
  for (const issue of gate.issues) {
    console.log(`  [INVALID] ${issue}`);
  }
  for (const reason of gate.reasons) console.log(`reason: ${reason}`);
  if (strict && !gate.unlocked) {
    console.log(
      gate.state === "approved-manual"
        ? "gate: human approval recorded — merge manually, automation stays off."
        : "gate: 🔒 locked (fail-closed)",
    );
  }
}

async function publish(
  args: Extract<BusArgs, { command: "publish" }>,
): Promise<void> {
  const repo = await resolveRepo(args.repo);
  const headSha = await resolveHead(args.pr, repo, args.headSha);
  const comments = await listComments(args.pr, repo);
  const plan = planPublish({
    block: {
      kind: args.kind,
      head_sha: headSha,
      machine: args.machine,
      verdict: args.verdict,
      model_sha256: args.modelSha256,
      metrics: args.metrics,
      generated_at: args.generatedAt ?? new Date().toISOString(),
      workflow: args.workflow,
    },
    comments,
  });
  const body = renderEvidenceComment(plan.block);
  reportPublish(plan, body, args);
  if (args.dryRun) return;

  if (plan.action === "update" && plan.commentId !== undefined) {
    await ghWithBody([
      "api",
      "-X",
      "PATCH",
      `repos/${repo}/issues/comments/${plan.commentId}`,
    ], body);
    console.error(`updated evidence comment ${plan.commentId}`);
    return;
  }
  await ghWithBody([
    "api",
    "-X",
    "POST",
    `repos/${repo}/issues/${args.pr}/comments`,
  ], body);
  console.error("created evidence comment");
}

async function verify(
  args: Extract<BusArgs, { command: "verify" }>,
): Promise<void> {
  const repo = await resolveRepo(args.repo);
  const headSha = await resolveHead(args.pr, repo, args.headSha);

  let files: string[] = args.files ?? [];
  if (files.length === 0 && args.filesFrom) {
    const raw = JSON.parse(await Deno.readTextFile(args.filesFrom));
    files = filesFromEvidenceBundle(raw);
  }
  if (files.length === 0) files = await prFiles(args.pr, repo);

  const humanApproved = args.humanApproval
    ? (await reviewDecision(args.pr, repo)) === "APPROVED"
    : false;

  const comments = await listComments(args.pr, repo);
  const gate = evaluateProofGate({ headSha, files, comments, humanApproved });

  if (args.out) {
    await Deno.mkdir(dirname(args.out), { recursive: true });
    await Deno.writeTextFile(args.out, JSON.stringify(gate, null, 2) + "\n");
  }
  if (args.json) {
    console.log(JSON.stringify(gate, null, 2));
  } else {
    reportVerify(gate, true);
  }

  // Fail-closed: a required kind that is missing, stale or failing is a red
  // gate. `approved-manual` is reported but still exits 1, because automation
  // must not proceed — a person merges that PR by hand.
  if (!gate.unlocked) Deno.exit(1);
}

function printHelp(): void {
  console.log(`s3si evidence bus — structured cross-machine proof for PRs

Usage:
  deno task evidence:publish --pr <n> --kind <proof-kind> --machine <name> \\
      --verdict pass|fail [--head-sha <sha>] [--model-sha256 <sha256>] \\
      [--metric key=value ...] [--workflow <name>] [--generated-at <iso>] \\
      [--repo <owner/name>] [--dry-run] [--json]

  deno task evidence:verify --pr <n> [--head-sha <sha>] \\
      [--files-from artifacts/pr-evidence.json | --files a.ts,b.css] \\
      [--human-approval] [--out artifacts/proof-gate.json] \\
      [--repo <owner/name>] [--json]

Proof kinds:
  ab-eval          real-recording / 13-disc AB through the real pipeline
  release-audit    packaged release artifact built, hashed and inspected
  ui-review        visual layer rendered and reviewed
  contract-audit   external wire contract (SplatNet 3 / stat.ink) exercised

Publishing is idempotent per (kind, machine): the previous comment from the
same machine for the same kind is rewritten in place. Verification accepts a
block only when verdict=pass and its head_sha is the PR's current head; a
fail, a stale head or a missing/malformed field keeps the gate locked.
`);
}

async function main(): Promise<void> {
  const argv = Deno.args;
  if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
    printHelp();
    return;
  }
  const args = parseBusArgs(argv);
  if (args.command === "publish") return await publish(args);
  return await verify(args);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(2);
  }
}
