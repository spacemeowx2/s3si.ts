/**
 * Read-only audit of the installed Windows regression for win-live-entry-0116.
 * Run against one private NSIS + OBS capture, never against a merged set of
 * successful stages. This does not publish evidence or close a support case.
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { expectLive, expectReplay } from "./obs-host.ts";

function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}

async function read(path: string) {
  return JSON.parse(await Deno.readTextFile(path));
}

const sequence = [
  "idle",
  "battle",
  "parallel",
  "after-replay",
  "after-battle",
  "next-battle",
  "end",
] as const;

export async function auditWindowsJourney(
  nativeReport: string,
  proofDir: string,
  installer: string,
) {
  const native = await read(nativeReport);
  check(
    native.mode === "original-nsis" && native.status === "pass" &&
      native.stage === "completed" && native.preflight === true &&
      native.preflightOnly === false && native.scratchRemoved === true,
    "Original installation and upgrade did not complete",
  );
  const steps: Record<string, unknown>[] = native.steps;
  let previous = -1;
  function step(name: string) {
    const index = steps.findIndex((s) => s.step === name);
    check(
      index > previous && steps.filter((s) => s.step === name).length === 1,
      "Missing, repeated or out-of-order step: " + name,
    );
    previous = index;
    return steps[index];
  }
  const fresh = step("fresh-install");
  const freshGui = step("fresh-gui");
  const old = step("base-install");
  const oldGui = step("base-gui");
  const prefs = step("old-gui-wrote-settings");
  const game = step("base-game-gui");
  const upgraded = step("upgrade");
  const upgradedGui = step("upgrade-gui");
  const retained = step("preferences-retained");
  const legacy = step("legacy-game-profile");
  check(
    step("upgrade-foreground").passed === true,
    "No live run from the upgraded GUI",
  );
  const sha256 = createHash("sha256");
  for await (const bytes of (await Deno.open(installer)).readable) {
    sha256.update(bytes);
  }
  const digest = sha256.digest("hex");
  const { candidate } = await read(
    join(dirname(installer), "installer-digests.json"),
  );
  const report = (name: string) => read(join(proofDir, name + ".json"));
  const s = await report("summary");
  check(
    /^[a-f0-9]{40}$/.test(s.sourceVersion) &&
      /^[a-f0-9]{64}$/.test(s.executable) &&
      candidate.files["s3si.exe"] === s.executable &&
      candidate.native.sha256 === digest &&
      candidate.head === s.sourceVersion &&
      candidate.version === fresh.version &&
      fresh.head === s.sourceVersion && upgraded.head === fresh.head &&
      fresh.sha256 === digest && upgraded.sha256 === digest &&
      typeof fresh.version === "string" && fresh.version !== old.version &&
      fresh.version === upgraded.version && fresh.reusedLocation === false &&
      upgraded.reusedLocation === true &&
      old.version === "0.11.6" &&
      old.sha256 ===
        "ff64da5a4dd4b2d96b4ea7b98ef919dc67956510e1e217b8ab2705ecd3012dc3" &&
      old.sha256 !== digest,
    "Installer or source revision mismatch",
  );
  const launches = [
    [fresh, freshGui],
    [old, oldGui],
    [old, game],
    [upgraded, upgradedGui],
  ];
  for (const [build, gui] of launches) {
    check(
      build.registrationVerified === true &&
        build.startTargetVerified === true &&
        build.uninstallerHashVerified === true &&
        gui.nativeWindow === true && gui.cleanExit === true &&
        gui.version === build.version &&
        Number(gui.runtimeHashes) > 0,
      "Incomplete native application launch",
    );
  }
  check(
    prefs.schemaVersion === 2 && prefs.replayPreference === true &&
      prefs.consentDeclined === true && retained.liveSettings === true &&
      retained.layout === true && retained.appSettings === true &&
      legacy.unchanged === true && legacy.sourceKind === "file" &&
      s.legacyProfile === true && s.startedFromOldReplay === true,
    "The live run must use the upgraded profile with its old replay preference",
  );
  const prep = s.upgradePreparation;
  check(
    prep?.emptyModelCache === true && prep.prepareClicked === true &&
      prep.verifiedModels === 9 && prep.verifiedWindowsFiles === 4 &&
      prep.launchClicked === true,
    "Prepare and verify models before starting live capture",
  );
  check(
    s.passed === true && s.guiQuit === true &&
      s.virtualCameraStopped === true &&
      s.camera === "OBS Virtual Camera" &&
      s.cameraOutput === "isolated media input" &&
      s.isolated === true && s.livePort !== s.replayPort &&
      [s.livePort, s.replayPort].every((p) =>
        Number.isInteger(p) && p >= 1024 && p <= 65535 && p !== 8765 &&
        p !== 4455
      ),
    "Incomplete or shared live session",
  );
  const first = await report("attach");
  check(
    first.stage === "attach" && first.run && first.browserUuid &&
      first.collection &&
      first.obsVersion === "33.0.3" && s.obsVersion === first.obsVersion &&
      s.collection === first.collection && s.livePort === first.livePort,
    "Wrong OBS attachment",
  );
  let frames = 0;
  for (const stage of sequence) {
    const row = await report(stage);
    const { live, replay, pixels } = row;
    check(
      row.stage === stage &&
        ["run", "browserUuid", "collection", "livePort", "obsVersion"].every(
          (k) => row[k] === first[k],
        ) &&
        live.mode === "live" && live.port === s.livePort,
      "Mixed OBS runs at " + stage,
    );
    const visible = expectLive(stage, live, frames);
    frames = live.frames;
    check(
      visible
        ? pixels.visible === true && pixels.kills.both >= 35 &&
          pixels.deaths.both >= 35
        : pixels.hidden === true && pixels.opaque === 0 &&
          Number.isInteger(pixels.extraDigits) && pixels.extraDigits >= 0 &&
          pixels.extraDigits <= 15,
      "Incorrect program visibility at " + stage,
    );
    if (stage === "battle") check(live.timer >= 285, "Missing match opening");
    if (stage === "next-battle") {
      check(live.timerSource === "inset", "No scaled restart");
    }
    if (stage === "parallel") {
      check(
        replay?.port === s.replayPort && s.player.frames > 0,
        "Wrong replay service",
      );
      expectReplay(replay, s.player.frames);
    } else check(!replay, "Unexpected replay session");
  }
  const w = s.wholeMatch;
  check(
    w?.elapsed >= 280 && w.active >= 280 && w.samples >= w.active &&
      w.latestFrame - w.firstFrame > 2000 && w.stale === 0 &&
      w.k === 4 && w.d === 8 && w.a === 2 &&
      w.failedHealth === 0 && w.obsMissing === 0,
    "Short or interrupted live match, or wrong live counts",
  );
  for (const battle of [1, 2]) {
    const glyph = s["overlayChange" + battle];
    check(
      glyph?.match === battle && glyph.visible === true && glyph.kills > 0 &&
        glyph.delta >= 20 && glyph.shared >= 35,
      "Score did not change in the OBS program",
    );
  }
  const [a, b] = [...s.history].sort((a, b) => a.id - b.id);
  // Annotated 2026-12-01 08-07-44.mkv, followed by the scaled restart clip.
  check(
    s.history.length === 2 && a.id === 1 && b.id === 2 && a.seconds >= 280 &&
      a.kills === 4 && a.deaths === 8 && a.assists === 2 && b.seconds >= 50 &&
      b.kills > 0,
    "Wrong match history or counts",
  );
  check(
    s.gateway.good > 0 && s.gateway.unavailable > 0 &&
      s.gateway.invalid === 0 &&
      s.translation1.status === "ok" && s.translation1.name === "translated" &&
      s.translation2.status === "unavailable" &&
      s.translation2.name === "original",
    "Translation and fallback were not both exercised",
  );
  return {
    head: s.sourceVersion,
    installerSha256: digest,
    obsVersion: s.obsVersion,
    samples: w.samples,
  };
}

if (import.meta.main) {
  if (Deno.args.length !== 3) {
    throw new Error(
      "Expected <native-result.json> <proof-directory> <installer.exe>",
    );
  }
  console.log(
    await auditWindowsJourney(Deno.args[0], Deno.args[1], Deno.args[2]),
  );
}
