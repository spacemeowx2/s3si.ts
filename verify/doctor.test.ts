import { assertEquals } from "../dev_deps.ts";
import { join } from "node:path";
import {
  assessBuildFreshness,
  nodeVersionCheck,
  parseSemver,
  versionAtLeast,
} from "./doctor.ts";

Deno.test("doctor build freshness: absent, fresh and stale artifacts", async () => {
  const root = await Deno.makeTempDir({ prefix: "s3si-doctor-" });
  try {
    await Deno.mkdir(join(root, "src"), { recursive: true });
    await Deno.mkdir(join(root, "out"), { recursive: true });
    const source = join(root, "src", "app.ts");
    const artifact = join(root, "out", "bundle.js");
    await Deno.writeTextFile(source, "export const x = 1;\n");

    const absent = await assessBuildFreshness(root, "out/bundle.js", ["src"]);
    assertEquals(absent.status, "absent");
    assertEquals(absent.artifact, "out/bundle.js");

    await Deno.writeTextFile(artifact, "bundle\n");
    await Deno.utime(artifact, new Date(200_000), new Date(200_000));
    await Deno.utime(source, new Date(100_000), new Date(100_000));
    const fresh = await assessBuildFreshness(root, "out/bundle.js", ["src"]);
    assertEquals(fresh.status, "fresh");

    await Deno.utime(source, new Date(300_000), new Date(300_000));
    const stale = await assessBuildFreshness(root, "out/bundle.js", ["src"]);
    assertEquals(stale.status, "stale");
    assertEquals(stale.newestSource, "src/app.ts");
    assertEquals(stale.artifactMtime, 200_000);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("doctor semver parsing compares versions numerically", () => {
  assertEquals(parseSemver("deno 2.9.8 (stable)"), [2, 9, 8]);
  assertEquals(parseSemver("go version go1.27.3 darwin/arm64"), [1, 27, 3]);
  assertEquals(parseSemver("v22.13.0"), [22, 13, 0]);
  assertEquals(parseSemver("no digits"), null);
  assertEquals(versionAtLeast("1.27.3", "1.27.3"), true);
  assertEquals(versionAtLeast("1.27.4", "1.27.3"), true);
  assertEquals(versionAtLeast("1.9.0", "1.10.0"), false);
  assertEquals(versionAtLeast("2.0.0", "10.0.0"), false);
  assertEquals(versionAtLeast("22.13.0", "22.6.0"), true);
});

Deno.test("doctor warns when Node is older than the GUI requirement", () => {
  assertEquals(nodeVersionCheck("v22.13.0", "22.6.0"), {
    status: "pass",
    detail: "v22.13.0",
  });
  const old = nodeVersionCheck("v20.11.0", "22.6.0");
  assertEquals(old.status, "warn");
  assertEquals(old.detail.includes("22.6.0"), true);
  assertEquals(nodeVersionCheck(null, "22.6.0").status, "warn");
});
