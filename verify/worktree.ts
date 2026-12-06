import { join, resolve } from "node:path";
import type { FeatureMap, PrContext } from "./types.ts";

const VERIFY_DIR = import.meta.dirname ?? resolve(".");
export const REPO_ROOT = resolve(VERIFY_DIR, "..");

export async function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>,
): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  const proc = new Deno.Command(cmd, {
    args,
    cwd,
    env,
    stdout: "piped",
    stderr: "piped",
  });
  const out = await proc.output();
  return {
    ok: out.success,
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

export async function loadFeatureMap(): Promise<FeatureMap> {
  const text = await Deno.readTextFile(join(VERIFY_DIR, "feature-map.json"));
  return JSON.parse(text) as FeatureMap;
}

export function mapChangedFilesToFeatures(
  changedFiles: string[],
  featureMap: FeatureMap,
): string[] {
  const matched = new Set<string>();
  for (const file of changedFiles) {
    const norm = file.replaceAll("\\", "/").replace(/^\.\//, "");
    for (const feature of featureMap.features) {
      for (const owner of feature.ownerPaths) {
        if (owner.endsWith("/")) {
          if (norm.startsWith(owner)) matched.add(feature.id);
        } else if (norm === owner) {
          matched.add(feature.id);
        }
      }
    }
  }
  return Array.from(matched).sort();
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

export interface PrepareOptions {
  pr?: number;
  ref?: string;
  target?: string;
  installGuiDeps?: boolean;
}

export async function prepareContext(opts: PrepareOptions): Promise<PrContext> {
  const featureMap = await loadFeatureMap();

  if (opts.pr !== undefined) {
    return await preparePrWorktree(
      opts.pr,
      featureMap,
      opts.installGuiDeps ?? true,
    );
  }
  if (opts.ref) {
    return await prepareRefWorktree(
      opts.ref,
      featureMap,
      opts.installGuiDeps ?? true,
    );
  }

  const targetDir = resolve(opts.target ?? REPO_ROOT);
  const head = await runCmd("git", ["rev-parse", "HEAD"], targetDir);
  const headSha = head.ok ? head.stdout.trim() : "unknown";
  const branchRes = await runCmd(
    "git",
    ["rev-parse", "--abbrev-ref", "HEAD"],
    targetDir,
  );
  const headBranch = branchRes.ok ? branchRes.stdout.trim() : undefined;

  let baseSha: string | undefined;
  let changedFiles: string[] = [];
  const mb = await runCmd(
    "git",
    ["merge-base", "HEAD", "origin/main"],
    targetDir,
  );
  if (mb.ok) {
    baseSha = mb.stdout.trim();
    const diff = await runCmd(
      "git",
      ["diff", "--name-only", `${baseSha}..HEAD`],
      targetDir,
    );
    const status = await runCmd("git", ["status", "--porcelain"], targetDir);
    const set = new Set<string>();
    if (diff.ok) {
      for (const line of diff.stdout.split("\n")) {
        if (line.trim()) set.add(line.trim());
      }
    }
    if (status.ok) {
      for (const line of status.stdout.split("\n")) {
        const f = line.slice(3).trim();
        if (f) set.add(f);
      }
    }
    changedFiles = Array.from(set).sort();
  }

  if (opts.installGuiDeps) {
    await ensureGuiNodeModules(targetDir);
  }

  return {
    source: "workspace",
    headBranch,
    baseBranch: "main",
    headSha,
    baseSha,
    targetDir,
    worktreeCreated: false,
    changedFiles,
    affectedFeatures: changedFiles.length > 0
      ? mapChangedFilesToFeatures(changedFiles, featureMap)
      : featureMap.features.map((f) => f.id),
  };
}

async function ensureGuiNodeModules(targetDir: string): Promise<void> {
  const guiDir = join(targetDir, "gui");
  const pkgLock = join(guiDir, "package-lock.json");
  const nodeModules = join(guiDir, "node_modules");
  if ((await exists(pkgLock)) && !(await exists(nodeModules))) {
    const res = await runCmd(
      "npm",
      ["ci", "--no-audit", "--no-fund"],
      guiDir,
    );
    if (!res.ok) {
      throw new Error(
        `npm ci failed in ${guiDir}:\n${res.stderr || res.stdout}`,
      );
    }
  }
}

async function preparePrWorktree(
  prNumber: number,
  featureMap: FeatureMap,
  installGuiDeps: boolean,
): Promise<PrContext> {
  let title: string | undefined;
  let url: string | undefined;
  let author: string | undefined;
  let headBranch: string | undefined;
  let baseBranch = "main";
  let headSha = "";
  let changedFiles: string[] = [];

  const gh = await runCmd(
    "gh",
    [
      "pr",
      "view",
      String(prNumber),
      "--json",
      "title,url,author,headRefName,baseRefName,headRefOid,files",
    ],
    REPO_ROOT,
  );
  if (gh.ok) {
    const data = JSON.parse(gh.stdout) as {
      title?: string;
      url?: string;
      author?: { login?: string };
      headRefName?: string;
      baseRefName?: string;
      headRefOid?: string;
      files?: Array<{ path: string }>;
    };
    title = data.title;
    url = data.url;
    author = data.author?.login;
    headBranch = data.headRefName;
    baseBranch = data.baseRefName ?? "main";
    headSha = data.headRefOid ?? "";
    changedFiles = (data.files ?? []).map((f) => f.path).sort();
  }

  let refToCheckout = "";
  const fetchPr = await runCmd(
    "git",
    [
      "fetch",
      "origin",
      `pull/${prNumber}/head:refs/accept/pr-${prNumber}`,
      "--force",
    ],
    REPO_ROOT,
  );
  if (fetchPr.ok) {
    refToCheckout = `refs/accept/pr-${prNumber}`;
  } else if (headBranch) {
    const checkRemote = await runCmd(
      "git",
      ["rev-parse", "--verify", `origin/${headBranch}`],
      REPO_ROOT,
    );
    if (checkRemote.ok) {
      refToCheckout = `origin/${headBranch}`;
    } else {
      const fetchBranch = await runCmd(
        "git",
        ["fetch", "origin", headBranch],
        REPO_ROOT,
      );
      if (fetchBranch.ok) refToCheckout = `origin/${headBranch}`;
    }
  }

  if (!refToCheckout) {
    throw new Error(
      `Unable to resolve git ref for PR #${prNumber}: ${fetchPr.stderr}`,
    );
  }

  const resolvedHead = await runCmd(
    "git",
    ["rev-parse", refToCheckout],
    REPO_ROOT,
  );
  if (resolvedHead.ok) headSha = resolvedHead.stdout.trim();

  const worktreeDir = join(REPO_ROOT, ".accept", "worktrees", `pr-${prNumber}`);
  await removeWorktree(worktreeDir);
  await Deno.mkdir(join(REPO_ROOT, ".accept", "worktrees"), {
    recursive: true,
  });

  const add = await runCmd(
    "git",
    ["worktree", "add", "--detach", worktreeDir, headSha],
    REPO_ROOT,
  );
  if (!add.ok) {
    throw new Error(`git worktree add failed:\n${add.stderr || add.stdout}`);
  }

  const mb = await runCmd(
    "git",
    ["merge-base", headSha, `origin/${baseBranch}`],
    REPO_ROOT,
  );
  const baseSha = mb.ok ? mb.stdout.trim() : undefined;

  if (changedFiles.length === 0 && baseSha) {
    const diff = await runCmd(
      "git",
      ["diff", "--name-only", `${baseSha}..${headSha}`],
      REPO_ROOT,
    );
    if (diff.ok) {
      changedFiles = diff.stdout.split("\n").map((s) => s.trim()).filter(
        Boolean,
      ).sort();
    }
  }

  if (installGuiDeps) {
    await ensureGuiNodeModules(worktreeDir);
  }

  return {
    source: "pr",
    prNumber,
    title,
    url,
    author,
    headBranch,
    baseBranch,
    headSha,
    baseSha,
    targetDir: worktreeDir,
    worktreeCreated: true,
    changedFiles,
    affectedFeatures: mapChangedFilesToFeatures(changedFiles, featureMap),
  };
}

async function prepareRefWorktree(
  ref: string,
  featureMap: FeatureMap,
  installGuiDeps: boolean,
): Promise<PrContext> {
  const resolved = await runCmd("git", ["rev-parse", ref], REPO_ROOT);
  if (!resolved.ok) {
    throw new Error(`Cannot resolve ref "${ref}": ${resolved.stderr}`);
  }
  const headSha = resolved.stdout.trim();
  const safeName = ref.replaceAll(/[^a-zA-Z0-9._-]/g, "_");
  const worktreeDir = join(
    REPO_ROOT,
    ".accept",
    "worktrees",
    `ref-${safeName}`,
  );
  await removeWorktree(worktreeDir);
  await Deno.mkdir(join(REPO_ROOT, ".accept", "worktrees"), {
    recursive: true,
  });

  const add = await runCmd(
    "git",
    ["worktree", "add", "--detach", worktreeDir, headSha],
    REPO_ROOT,
  );
  if (!add.ok) {
    throw new Error(`git worktree add failed:\n${add.stderr || add.stdout}`);
  }

  const mb = await runCmd(
    "git",
    ["merge-base", headSha, "origin/main"],
    REPO_ROOT,
  );
  const baseSha = mb.ok ? mb.stdout.trim() : undefined;
  let changedFiles: string[] = [];
  if (baseSha) {
    const diff = await runCmd(
      "git",
      ["diff", "--name-only", `${baseSha}..${headSha}`],
      REPO_ROOT,
    );
    if (diff.ok) {
      changedFiles = diff.stdout.split("\n").map((s) => s.trim()).filter(
        Boolean,
      ).sort();
    }
  }

  if (installGuiDeps) {
    await ensureGuiNodeModules(worktreeDir);
  }

  return {
    source: "ref",
    headBranch: ref,
    baseBranch: "main",
    headSha,
    baseSha,
    targetDir: worktreeDir,
    worktreeCreated: true,
    changedFiles,
    affectedFeatures: mapChangedFilesToFeatures(changedFiles, featureMap),
  };
}

export async function removeWorktree(worktreeDir: string): Promise<void> {
  if (!(await exists(worktreeDir))) return;
  await runCmd(
    "git",
    ["worktree", "remove", "--force", worktreeDir],
    REPO_ROOT,
  );
  await Deno.remove(worktreeDir, { recursive: true }).catch(() => undefined);
}
