/** Recheck the actual merged PR at the last point before publishing a GUI tag. */
import { type EvidenceComment, parseEvidenceComments } from "./evidence.ts";
import { describeProofGate, evaluateProofGate } from "./gate.ts";

type Association = {
  number: number;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string };
  base: { ref: string };
};
type Commit = { tree: { sha: string } };
type File = { filename: string; previous_filename?: string };
type Comment = EvidenceComment & { author_association: string };
type Get = <T>(path: string) => Promise<T>;

export async function verifyRelease(get: Get, merge: string, deb: string) {
  async function pages<T>(path: string) {
    const rows: T[] = [];
    for (let page = 1;; page++) {
      const batch = await get<T[]>(path + "?per_page=100&page=" + page);
      if (!Array.isArray(batch)) throw Error("Invalid GitHub list");
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
  }
  const candidates = (await pages<Association>("commits/" + merge + "/pulls"))
    .filter((pr) =>
      pr.merged_at && pr.merge_commit_sha === merge && pr.base.ref === "main"
    );
  if (candidates.length !== 1) {
    throw Error("Expected one merged release PR for this tag");
  }
  const pr = candidates[0];
  const head = pr.head.sha;
  if (!/^[a-f0-9]{40}$/.test(head)) throw Error("Missing PR head SHA");
  const [tagged, tested] = await Promise.all(
    [merge, head].map((sha) => get<Commit>("git/commits/" + sha)),
  );
  if (!tested.tree.sha || tagged.tree.sha !== tested.tree.sha) {
    throw Error("Tagged tree differs from tested PR");
  }
  const files = await pages<File>("pulls/" + pr.number + "/files");
  const { changed_files } = await get<{ changed_files: number }>(
    "pulls/" + pr.number,
  );
  if (!files.length || files.length !== changed_files) {
    throw Error("Incomplete PR diff");
  }
  const comments = await pages<Comment>("issues/" + pr.number + "/comments");
  const { blocks } = parseEvidenceComments(
    comments.filter((c) =>
      ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.author_association)
    ),
  );
  const gate = evaluateProofGate({
    headSha: head,
    files: files.flatMap((f) =>
      f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]
    ),
    blocks,
  });
  if (!gate.unlocked) throw Error(describeProofGate(gate));
  // Tag publication requires full SHAs and the actual prepared artifact.
  for (const kind of new Set([...gate.required, "release-audit"])) {
    if (
      !blocks.some(({ block: b }) =>
        b.kind === kind && b.head_sha === head && b.verdict === "pass" &&
        (kind !== "release-audit" || b.model_sha256 === deb) &&
        (kind !== "ab-eval" || b.machine === "S8845Box")
      )
    ) {
      throw Error("Missing matching " + kind + " for release");
    }
  }
  return { pr: pr.number, head, required: gate.required };
}

if (import.meta.main) {
  const repo = Deno.env.get("GITHUB_REPOSITORY")!;
  const token = Deno.env.get("GITHUB_TOKEN");
  const merge = Deno.env.get("GITHUB_SHA")!;
  const pin = JSON.parse(await Deno.readTextFile("nix/release-artifact.json"));
  if (
    !token || !repo || !merge || !pin.tag ||
    pin.tag !== Deno.env.get("GITHUB_REF_NAME")
  ) throw Error("Invalid tag or release context");
  const result = await verifyRelease(
    async <T>(path: string) => {
      const response = await fetch(
        "https://api.github.com/repos/" + repo + "/" + path,
        {
          headers: {
            Authorization: "Bearer " + token,
            "User-Agent": "s3si-release-gate",
          },
          redirect: "error",
        },
      );
      if (!response.ok) {
        throw Error("Unable to verify " + path + " (" + response.status + ")");
      }
      return await response.json() as T;
    },
    merge,
    pin.sha256,
  );
  console.log(
    "Verified release PR",
    result.pr,
    result.head,
    result.required.join(", "),
  );
}
