import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { auditWindowsJourney } from "./windows-journey.ts";

// Synthetic receipts exercise the checker only. No installer is executed.
Deno.test("the installed Windows journey rejects a fallback run and partial results", async () => {
  const dir = await Deno.makeTempDir();
  const installer = join(dir, "sample.exe");
  const result = join(dir, "native-result.json");
  const write = (name: string, data: unknown) =>
    Deno.writeTextFile(join(dir, name + ".json"), JSON.stringify(data));
  const audit = () => auditWindowsJourney(result, dir, installer);
  const head = "1".repeat(40);
  const build = {
    head,
    version: "test",
    registrationVerified: true,
    uninstallerHashVerified: true,
    startTargetVerified: true,
    sha256: createHash("sha256").update("sample").digest("hex"),
  };
  const gui = {
    version: build.version,
    nativeWindow: true,
    cleanExit: true,
    runtimeHashes: 54,
  };
  const old = { version: "0.11.6" };
  const native = {
    mode: "original-nsis",
    status: "pass",
    stage: "completed",
    scratchRemoved: true,
    preflight: true,
    preflightOnly: false,
    steps: [
      { step: "fresh-install", ...build, reusedLocation: false },
      { step: "fresh-gui", ...gui },
      {
        step: "base-install",
        ...build,
        ...old,
        sha256:
          "ff64da5a4dd4b2d96b4ea7b98ef919dc67956510e1e217b8ab2705ecd3012dc3",
      },
      { step: "base-gui", ...gui, ...old },
      {
        step: "old-gui-wrote-settings",
        schemaVersion: 2,
        replayPreference: true,
        consentDeclined: true,
      },
      { step: "base-game-gui", ...gui, ...old },
      { step: "upgrade", ...build, reusedLocation: true },
      { step: "upgrade-gui", ...gui },
      {
        step: "preferences-retained",
        liveSettings: true,
        layout: true,
        appSettings: true,
      },
      { step: "legacy-game-profile", unchanged: true, sourceKind: "file" },
      { step: "upgrade-foreground", passed: true },
    ],
  };
  const shared = { obsVersion: "33.0.3", livePort: 52001, collection: "test" };
  const attach = {
    ...shared,
    stage: "attach",
    browserUuid: "test",
    run: "first",
  };
  const glyph = { visible: true, kills: 1, delta: 187, shared: 148 };
  const s = {
    ...shared,
    passed: true,
    guiQuit: true,
    virtualCameraStopped: true,
    sourceVersion: head,
    executable: "a".repeat(64),
    legacyProfile: true,
    startedFromOldReplay: true,
    upgradePreparation: {
      emptyModelCache: true,
      prepareClicked: true,
      verifiedModels: 9,
      verifiedWindowsFiles: 4,
      launchClicked: true,
    },
    camera: "OBS Virtual Camera",
    cameraOutput: "isolated media input",
    isolated: true,
    replayPort: 52002,
    player: { frames: 1 },
    wholeMatch: {
      k: 4,
      d: 8,
      a: 2,
      elapsed: 310,
      active: 301,
      samples: 302,
      firstFrame: 30,
      latestFrame: 3130,
      stale: 0,
      failedHealth: 0,
      obsMissing: 0,
    },
    overlayChange1: { ...glyph, match: 1 },
    overlayChange2: { ...glyph, match: 2 },
    history: [{ id: 2, seconds: 58, kills: 2 }, {
      id: 1,
      seconds: 311,
      kills: 4,
      deaths: 8,
      assists: 2,
    }],
    gateway: { good: 4, unavailable: 2, invalid: 0 },
    translation1: { status: "ok", name: "translated" },
    translation2: { status: "unavailable", name: "original" },
  };
  try {
    await Deno.writeTextFile(installer, "sample");
    await write("installer-digests", {
      candidate: {
        head,
        version: build.version,
        native: { sha256: build.sha256 },
        files: { "s3si.exe": s.executable },
      },
    });
    await write("native-result", native);
    await write("summary", s);
    await write("attach", attach);
    let frames = 0;
    for (
      const [stage, battle, active] of [
        ["idle", 0, false],
        ["battle", 1, true],
        ["parallel", 1, true],
        ["after-replay", 1, true],
        ["after-battle", 1, false],
        ["next-battle", 2, true],
        ["end", 2, false],
      ] as const
    ) {
      const live = {
        mode: "live",
        port: s.livePort,
        obs: 1,
        players: 0,
        battle,
        active,
        frames: ++frames,
        context: active ? "hud" : "menu",
        entry: active ? "in_match" : "waiting_hud",
        timerValid: active,
        timer: 300,
        timerSource: battle === 2 ? "inset" : "nominal",
      };
      const pixels = active
        ? { visible: true, kills: { both: 248 }, deaths: { both: 253 } }
        : { hidden: true, opaque: 0, extraDigits: 7 };
      const replay = stage === "parallel"
        ? {
          mode: "file",
          obs: 0,
          players: 1,
          port: s.replayPort,
          active: true,
          frames: 3,
        }
        : undefined;
      await write(stage, { ...attach, stage, live, replay, pixels });
    }
    assert.equal((await audit()).installerSha256, build.sha256);
    await write("native-result", {
      ...native,
      stage: "upgrade-foreground",
      status: "failed",
    });
    await assert.rejects(audit, /did not complete/);
    await write("native-result", native);
    for (
      const [changes, reason] of [
        [{ executable: "b".repeat(64) }, /mismatch/],
        [{ legacyProfile: false }, /upgraded profile/],
        [{
          upgradePreparation: {
            ...s.upgradePreparation,
            prepareClicked: false,
          },
        }, /Prepare/],
        [{ replayPort: s.livePort }, /shared/],
        [{ wholeMatch: { ...s.wholeMatch, elapsed: 58 } }, /interrupted/],
        [{ wholeMatch: { ...s.wholeMatch, k: 0 } }, /live counts/],
        [{ wholeMatch: { ...s.wholeMatch, obsMissing: 1 } }, /interrupted/],
        [{ overlayChange1: { ...s.overlayChange1, delta: 0 } }, /Score/],
        [{ history: [s.history[0]] }, /history/],
        [{ translation2: s.translation1 }, /fallback/],
      ] as const
    ) {
      await write("summary", { ...s, ...changes });
      await assert.rejects(audit, reason);
    }
    await write("summary", s);
    await write("attach", { ...attach, run: "different" });
    await assert.rejects(audit, /Mixed OBS runs/);
    await Deno.writeTextFile(installer, "replaced");
    await assert.rejects(audit, /mismatch/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
