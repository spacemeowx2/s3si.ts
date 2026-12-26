import { rejects } from "node:assert/strict";
import { assertEquals } from "../../dev_deps.ts";
import { renderEvidenceComment } from "./evidence.ts";
import { strictGolden } from "./test-fixtures.ts";
import { verifyRelease } from "./release.ts";
const head = "a".repeat(40), merge = "b".repeat(40), deb = "c".repeat(64);
function fixture() {
  const comments = (["ab-eval", "release-audit"] as const).map((kind, id) => ({
    id,
    author_association: "OWNER",
    body: renderEvidenceComment({
      kind,
      head_sha: head,
      machine: kind === "ab-eval" ? "S8845Box" : "builder",
      verdict: "pass",
      model_sha256: deb,
      metrics: strictGolden,
    }),
  }));
  const data: Record<string, unknown> = {
    ["commits/" + merge + "/pulls"]: [{
      number: 5,
      base: { ref: "main" },
      head: { sha: head },
      merge_commit_sha: merge,
      merged_at: "2026-01-01",
    }],
    ["git/commits/" + merge]: { tree: { sha: "tree1" } },
    ["git/commits/" + head]: { tree: { sha: "tree1" } },
    "pulls/5": { changed_files: 2 },
    "pulls/5/files": [{ filename: "video-analyzer/live_next/pipeline.ts" }, {
      filename: "nix/release-artifact.json",
    }],
    "issues/5/comments": comments,
  };
  return {
    data,
    comments,
    get: <T>(path: string) => Promise.resolve(data[path.split("?")[0]] as T),
  };
}
Deno.test("release: merged tree, full PR diff, author, strict results and deb must match", async () => {
  const { get, data, comments } = fixture();
  assertEquals((await verifyRelease(get, merge, deb)).head, head);
  await rejects(
    () => verifyRelease(get, merge, "d".repeat(64)),
    /release-audit/,
  );
  comments[0].author_association = "NONE";
  await rejects(() => verifyRelease(get, merge, deb), /ab-eval/);
  comments[0].author_association = "OWNER";
  comments[0].body = comments[0].body.replace(
    '"desktop_gate_perf_pass":1',
    '"desktop_gate_perf_pass":0',
  );
  await rejects(() => verifyRelease(get, merge, deb), /ab-eval/);
  data["pulls/5"] = { changed_files: 3 };
  await rejects(() => verifyRelease(get, merge, deb), /Incomplete/);
  data["git/commits/" + merge] = { tree: { sha: "tree2" } };
  await rejects(() => verifyRelease(get, merge, deb), /tree differs/);
  data["commits/" + merge + "/pulls"] = [];
  await rejects(() => verifyRelease(get, merge, deb), /merged release PR/);
});
