import { assert, assertEquals } from "../dev_deps.ts";
import fixture from "./fixtures/support-followup.json" with { type: "json" };
import { assessFollowup, type Followup } from "./support-followup.ts";

const target = { version: "1.2.4", head: "a".repeat(40) };
const reply = { version: "1.2.4", at: "2025-01-04T12:00:00Z" };

function complete(): Followup {
  const record = structuredClone(fixture);
  for (const key of Object.keys(record.verification.checks)) {
    Reflect.set(record.verification.checks, key, "pass");
  }
  return record as Followup;
}

Deno.test("verification needs every Windows check on one build, not a player reply", () => {
  const record = complete();
  assertEquals(assessFollowup(record, target).state, "verified");
  record.playerConfirmation = reply;
  assertEquals(assessFollowup(record, target).state, "recovered");
  assertEquals(
    assessFollowup(record, { ...target, head: "b".repeat(40) }).state,
    "changed",
  );
  assert(!assessFollowup(record, { ...target, version: "1.2.5" }).verified);
  for (const key of Object.keys(record.verification!.checks)) {
    for (const status of ["skipped", "untested", "fail", undefined]) {
      Reflect.set(record.verification!.checks, key, status);
      const result = assessFollowup(record, target);
      assert(!result.verified && !result.recovered, key);
    }
    Reflect.set(record.verification!.checks, key, "pass");
  }
});

Deno.test("new failures reopen the case, old reviews and replies cannot close it", () => {
  const record = complete();
  record.playerConfirmation = { ...reply, version: "1.2.3" };
  assert(!assessFollowup(record, target).recovered);
  record.playerConfirmation = { ...reply, at: record.lastFailure.at };
  assert(!assessFollowup(record, target).recovered);
  record.playerConfirmation = reply;
  for (const key of ["commentsCheckedAt", "feedbackCheckedAt"] as const) {
    const old = { ...record, [key]: record.lastFailure.at };
    assert(!assessFollowup(old, target).verified);
  }
  record.lastFailure = { ...reply, at: "2025-01-06T12:00:00Z" };
  assertEquals(assessFollowup(record, target).state, "open");
});

Deno.test("normal reporting stays open while unsupported or unbound claims fail", async () => {
  const run = async (...args: string[]) => {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read",
        "support-followup.ts",
        "fixtures/support-followup.json",
        ...args,
      ],
      cwd: import.meta.dirname,
    }).output();
    return result.code;
  };
  assertEquals(await run(), 0);
  assertEquals(await run("--claim", "verified"), 2);
  const args = ["--head", target.head, "--version", target.version];
  assertEquals(await run("--claim", "verified", ...args), 1);
  assertEquals(await run("--claim", "recovered", ...args), 1);
  assertEquals(await run("--claim", "recoverd", ...args), 2);
});
