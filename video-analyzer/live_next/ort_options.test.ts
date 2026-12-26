import { assert, assertEquals } from "../../dev_deps.ts";
import { ortOptions } from "./ort_options.ts";
import { SENSOR_FINGERPRINT_FILES } from "./observation_freshness.ts";

Deno.test("Apple silicon avoids the crashing SME path with the native string session option", () => {
  const apple = { os: "darwin", arch: "aarch64" } as const;
  assertEquals(ortOptions(2, apple), {
    intraOpNumThreads: 2,
    interOpNumThreads: 1,
    extra: { "mlas.disable_kleidiai": "1" },
  });
  for (
    const platform of [
      { os: "darwin", arch: "x86_64" },
      { os: "windows", arch: "x86_64" },
      { os: "linux", arch: "aarch64" },
      { os: "windows", arch: "aarch64" },
    ] as const
  ) {
    assertEquals(ortOptions(3, platform), {
      intraOpNumThreads: 3,
      interOpNumThreads: 1,
    });
  }
  assert(SENSOR_FINGERPRINT_FILES.includes("ort_options.ts"));
});
