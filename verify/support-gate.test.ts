import { join } from "node:path";
import { assert, assertEquals } from "../dev_deps.ts";
import fixture from "./fixtures/support-followup.json" with { type: "json" };
import { checkSupportCases, releaseCandidate } from "./support-gate.ts";
import {
  checks,
  type Followup,
  publishedInstaller,
  setupName,
} from "./support-followup.ts";

const root = join(import.meta.dirname!, "..");
const id = "win-live-entry-0116";
const installer = {
  version: fixture.verification.version,
  head: fixture.verification.head,
  installerSha256: fixture.verification.installerSha256,
  publishedAt: "2025-01-03T06:00:00Z",
};

async function rejects(action: () => Promise<unknown>, reason: string) {
  try {
    await action();
  } catch (error) {
    assert(error instanceof Error && error.message.includes(reason), reason);
    return;
  }
  throw new Error(`Expected rejection: ${reason}`);
}

function verified() {
  const record = {
    ...structuredClone(fixture),
    id,
    state: "verified" as const,
  };
  for (const check of checks) record.verification.checks[check] = "pass";
  return record as Followup & { state: "verified" };
}

Deno.test("a tracked case cannot be hidden, skipped or replaced with a fictional record", async () => {
  const changed = { ...fixture as Followup, id, state: "changed" as const };
  const offline = () => Promise.reject(new Error("unexpected release lookup"));
  const result = await checkSupportCases([changed], undefined, offline);
  assert(result[0].includes("obsBattleVisible:untested"));
  assert(result[0].includes(changed.lastFailure.version));
  assert(result[0].includes(changed.commentsCheckedAt));
  assert(result[0].includes(changed.feedbackCheckedAt));
  await rejects(() => checkSupportCases([]), "Missing");
  await rejects(() => checkSupportCases([changed, changed]), "Duplicate");
  await rejects(
    () => checkSupportCases([{ ...changed, id: fixture.id }]),
    "Missing",
  );
  for (
    const bad of [{ skip: true }, { player: "not-for-publication" }, {
      state: "skipped",
    }, { verification: { ...fixture.verification, log: "private" } }]
  ) {
    await rejects(
      () => checkSupportCases([{ ...changed, ...bad } as typeof changed]),
      "state" in bad ? "unsupported state" : "Unexpected case fields",
    );
  }
  await rejects(
    () =>
      checkSupportCases([{
        ...changed,
        commentsCheckedAt: "2100-01-01T00:00:00Z",
      }]),
    "future evidence",
  );
});

Deno.test("positive claims require the published Windows asset, tested SHA, two reviews and a separate player confirmation", async () => {
  const v = verified();
  const run = (
    record: Parameters<typeof checkSupportCases>[0][number],
    release = installer,
  ) => checkSupportCases([record], undefined, () => Promise.resolve(release));
  assert((await run(v))[0].includes("awaiting player confirmation"));
  for (const field of ["head", "installerSha256", "version"] as const) {
    const bad = {
      ...installer,
      [field]: field === "version"
        ? "1.2.5"
        : "0".repeat(installer[field].length),
    };
    await rejects(() => run(v, bad), "mismatch");
  }
  await rejects(
    () => run(v, { ...installer, publishedAt: v.lastFailure.at }),
    "does not cover",
  );
  await rejects(
    () =>
      checkSupportCases(
        [v],
        undefined,
        () => Promise.reject(new Error("offline")),
      ),
    "offline",
  );
  const noDigest = verified();
  delete noDigest.verification!.installerSha256;
  await rejects(() => run(noDigest), "missing-installer");
  for (const field of ["commentsCheckedAt", "feedbackCheckedAt"] as const) {
    await rejects(
      () => run({ ...v, [field]: v.lastFailure.at }),
      "unsupported state",
    );
  }
  const claim = { ...v, state: "recovered" as const };
  await rejects(() => run(claim), "no matching player confirmation");
  const playerConfirmation = {
    version: installer.version,
    at: "2025-01-04T00:00:00Z",
  };
  const recovered = { ...claim, playerConfirmation };
  await rejects(
    () => run({ ...claim, playerConfirmation: v.lastFailure }),
    "unsupported state",
  );
  await rejects(
    () =>
      run({
        ...claim,
        playerConfirmation: { ...playerConfirmation, at: v.changedAt! },
      }),
    "unsupported state",
  );
  await rejects(
    () =>
      run({
        ...recovered,
        lastFailure: { ...playerConfirmation, at: "2025-01-06T00:00:00Z" },
      }),
    "open",
  );
  await rejects(
    () => run(recovered, { ...installer, publishedAt: "2025-01-04T00:00:01Z" }),
    "does not cover",
  );
  assert((await run(recovered))[0].includes("recovered"));
});

Deno.test("published claims reject test builds, missing releases and incomplete assets", async () => {
  const tag = `shell-v${installer.version}`;
  const asset = {
    name: setupName(installer.version),
    state: "uploaded",
    digest: `sha256:${installer.installerSha256}`,
  };
  const query = (override: object) =>
    publishedInstaller(installer.version, (path: string) => {
      if (path === `git/ref/tags/${tag}`) {
        return Promise.resolve({
          object: { type: "commit", sha: installer.head },
        });
      }
      assertEquals(path, `releases/tags/${tag}`);
      return Promise.resolve({
        tag_name: tag,
        published_at: installer.publishedAt,
        draft: false,
        prerelease: false,
        assets: [asset],
        ...override,
      });
    });
  assertEquals(await query({}), installer);
  for (
    const invalid of [
      { draft: true },
      { prerelease: true },
      { published_at: null },
      { tag_name: tag + "-qa" },
      { assets: [] },
      { assets: [{ ...asset, state: "new" }] },
      { assets: [{ ...asset, digest: null }] },
      { assets: [{ ...asset, name: "QA-" + asset.name }] },
    ]
  ) {
    await rejects(() => query(invalid), "Missing published Windows installer");
  }
  await rejects(() => publishedInstaller("1.2.4-qa"), "Invalid shell version");
});

Deno.test("release gate hashes the actual setup file for this tag and never infers player recovery", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = join(dir, setupName(installer.version));
    const load = () => releaseCandidate("shell-v1.2.4", installer.head, dir);
    await Deno.writeTextFile(file, "test installer");
    const candidate = await load();
    const v = verified();
    v.verification!.installerSha256 = candidate.installerSha256;
    const offline = () =>
      Promise.reject(new Error("unexpected release lookup"));
    assert(
      (await checkSupportCases([v], candidate, offline))[0].includes(
        "verified",
      ),
    );
    const reply = { version: installer.version, at: "2025-01-04T00:00:00Z" };
    await rejects(
      () =>
        checkSupportCases(
          [{ ...v, state: "recovered", playerConfirmation: reply }],
          candidate,
          offline,
        ),
      "before publication",
    );
    await Deno.writeTextFile(file, "different installer");
    const rebuilt = await load();
    await rejects(() => checkSupportCases([v], rebuilt, offline), "mismatch");
    await rejects(
      () =>
        checkSupportCases([v], { ...candidate, head: "e".repeat(40) }, offline),
      "mismatch",
    );
    await checkSupportCases([v], { ...rebuilt, version: "1.2.5" }, offline);
    await Deno.writeTextFile(file, "");
    await rejects(load, "Empty Windows installer");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// Invoke the production fast gate on a disposable tree. A false-green case
// must fail before other commands or a non-existent media directory matter.
Deno.test("verify:fast automatically rejects unsupported claims in the checked-in case register", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(dir, "verify"));
    for (
      const name of [
        "deno.json",
        "verify/support-followup.ts",
        "verify/support-gate.ts",
      ]
    ) {
      await Deno.copyFile(join(root, name), join(dir, name));
    }
    const path = "verify/support-cases.json";
    const current = JSON.parse(await Deno.readTextFile(join(root, path)));
    assert(current.some((c: Followup) => c.id === id));
    for (const state of ["verified", "recovered"]) {
      await Deno.writeTextFile(
        join(dir, path),
        JSON.stringify([{ ...fixture, id, state }]),
      );
      const result = await new Deno.Command(Deno.execPath(), {
        cwd: root,
        args: ["task", "verify:fast", `--root=${dir}`],
      }).output();
      assertEquals(result.code, 1);
      const text = new TextDecoder().decode(result.stdout);
      assert(text.includes("[FAIL] Support case evidence"), text);
      assert(text.includes("unsupported state"), text);
      assert(text.includes("obsBattleVisible:untested"), text);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("support gate runs on CI and on downloaded artifacts before publishing", async () => {
  const read = (name: string) =>
    Deno.readTextFile(join(root, ".github", "workflows", name));
  const ci = await read("ci.yaml");
  assert(ci.includes("deno task verify:support |"));
  const release = (await read("gui.yaml")).split("\n  release:")[1];
  const download = release.indexOf("actions/download-artifact");
  const gate = release.indexOf(
    'deno task verify:support --tag "$GITHUB_REF_NAME" --head "$GITHUB_SHA" --release-dir "$GITHUB_WORKSPACE/release"',
  );
  const publish = release.indexOf("softprops/action-gh-release");
  assert(download >= 0 && download < gate && gate < publish);
  const proof = release.indexOf("verify/proof/release.ts");
  assert(download < proof && proof < publish);
  assert(!release.includes("continue-on-error: true"));
});
