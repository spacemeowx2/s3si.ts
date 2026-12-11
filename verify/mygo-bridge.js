// Injected via CDP Page.addScriptToEvaluateOnNewDocument before gui/dist boots.
// Provides a faithful in-browser implementation of globalThis.mygo so the real
// React bundle runs in headless Chromium without a native WebView shell.
(() => {
  const listeners = new Map();
  const calls = [];

  const emit = (name, payload) => {
    const set = listeners.get(name);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch (err) {
        console.error("[verify-bridge] listener error on", name, err);
      }
    }
  };

  const appInfo = {
    version: "0.1.4-verify",
    platform: "darwin",
    dataDir: "/tmp/s3si-verify-data",
  };

  let runtimeView = {
    shellVersion: "0.1.4-verify",
    denoVersion: "2.9.8",
    denoPath: "/opt/homebrew/bin/deno",
    s3siVersion: "0.6.1",
    s3siPath: "/tmp/s3si-verify-data/runtime/s3si.js",
    s3siSource: "内置",
    s3siCommit: "6d4f2ad",
    repo: "spacemeowx2/s3si.ts",
    autoCheckUpdate: true,
    loginMode: "external",
    language: "zh-CN",
    languagePreference: "zh-CN",
    updateAvailable: false,
    latestVersion: "0.6.1",
    dataDir: "/tmp/s3si-verify-data",
  };

  const profiles = [
    {
      id: "prof-main",
      name: "Main Inkling",
      dir: "/tmp/s3si-verify-data/profiles/prof-main",
      profilePath: "/tmp/s3si-verify-data/profiles/prof-main/profile.json",
      enabled: true,
      intervalMinutes: 15,
      exporters: ["stat.ink", "file"],
      userLang: "zh-CN",
      nxapiClientId: "",
      statInkApiKey: "test-key",
      splashcatApiKey: "",
      tokenFile: "",
      fileExportPath: "./export",
      cacheDir: "./cache",
      hasSessionToken: true,
      hasGToken: true,
      nxapiConsent: true,
      lastRunAt: new Date(Date.now() - 120_000).toISOString(),
      lastSuccessAt: new Date(Date.now() - 120_000).toISOString(),
      nextRunAt: new Date(Date.now() + 780_000).toISOString(),
      lastError: "",
      setupError: "",
      lastUploaded: 3,
      running: false,
      logPath: "/tmp/s3si-verify-data/profiles/prof-main/s3si.log",
      profileSizeLabel: "12 KB",
    },
    {
      id: "prof-second",
      name: "Fresh Squid",
      dir: "/tmp/s3si-verify-data/profiles/prof-second",
      profilePath: "/tmp/s3si-verify-data/profiles/prof-second/profile.json",
      enabled: true,
      intervalMinutes: 30,
      exporters: ["stat.ink"],
      userLang: "zh-CN",
      nxapiClientId: "",
      statInkApiKey: "",
      splashcatApiKey: "",
      tokenFile: "",
      fileExportPath: "./export",
      cacheDir: "./cache",
      hasSessionToken: false,
      hasGToken: false,
      nxapiConsent: false,
      lastRunAt: "",
      lastSuccessAt: "",
      nextRunAt: "",
      lastError: "",
      setupError: "请先在设置中填写 stat.ink API key",
      lastUploaded: 0,
      running: false,
      logPath: "/tmp/s3si-verify-data/profiles/prof-second/s3si.log",
      profileSizeLabel: "2 KB",
    },
  ];

  // Mirrors gui/profile.go setupError: exporter presence first, then the API
  // keys each selected exporter needs.
  const computeSetupError = (p) => {
    if (!p.exporters || p.exporters.length === 0) return "请选择一个导出目标";
    for (const name of p.exporters) {
      if (name === "stat.ink" && !p.statInkApiKey) {
        return "请先在设置中填写 stat.ink API key";
      }
      if (name === "splashcat" && !p.splashcatApiKey) {
        return "请先在设置中填写 Splashcat API key";
      }
    }
    return "";
  };

  const cloneProfiles = () => profiles.map((p) => ({ ...p }));
  const broadcastProfiles = () => emit("profiles:changed", cloneProfiles());
  const uploadProgress = new Map();

  let liveSettings = {
    sourceKind: "live",
    source: "OBS Virtual Camera",
    file: "",
    loop: false,
    realtime: true,
    port: 8765,
    fps: 10,
    autoLayout: true,
    team: true,
    llm: false,
    llmUrl: "http://127.0.0.1:3425/v1/chat/completions",
    llmModel: "auto/glm-5.3-flash",
    offsetX: 0,
    offsetY: 0,
    modelsBaseUrl: "",
    ffmpegPath: "",
    ffmpegBaseUrl: "",
    startOnLaunch: false,
    autoRestart: true,
    lanCompanion: false,
    lanIP: "",
    lanToken: "abcd2345",
    uiLang: "auto",
    experienceProgramConsent: "accepted",
    recordingDir: "",
  };

  const initialConsent =
    new URLSearchParams(location.search).get("consent") === "unset"
      ? "unset"
      : "accepted";
  let matchDataSettings = {
    experienceProgramConsent: initialConsent,
    recordingDir: "",
  };

  const recentMatch = (id, minutesAgo, recognized, team, truth, diffs) => {
    const started = new Date(Date.now() - minutesAgo * 60 * 1000);
    const ended = new Date(started.getTime() + 4 * 60 * 1000);
    return {
      sampleId: id,
      startedAt: started.toISOString(),
      endedAt: ended.toISOString(),
      battleId: minutesAgo,
      recognized,
      teamKills: team[0],
      teamDeaths: team[1],
      sourceKind: "live",
      events: [
        { t: 42, kind: "kill", kills: 1, deaths: 0, assists: 0 },
        { t: 96, kind: "death", kills: 1, deaths: 1, assists: 0 },
      ],
      truth,
      diffs,
      alignNote: truth ? "start within 12s" : "",
      recording: null,
      telemetry: truth ? "sent" : "unconfigured",
      feedbackAt: "",
    };
  };

  let liveMatches = [
    recentMatch(
      "m_20261210_120000_ab12cd34",
      10,
      { kills: 4, deaths: 2, assists: 1 },
      [12, 9],
      {
        battleId: "VsHistoryDetail-1",
        playedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        mode: "BANKARA",
        rule: "Area",
        stage: "MakoMart",
        weapon: "Splattershot",
        result: "WIN",
        duration: 240,
        kills: 5,
        deaths: 2,
        assists: 1,
        specials: 2,
      },
      [
        { field: "kills", local: 4, truth: 5, delta: -1, match: false },
        { field: "deaths", local: 2, truth: 2, delta: 0, match: true },
        { field: "assists", local: 1, truth: 1, delta: 0, match: true },
      ],
    ),
    recentMatch(
      "m_20261210_114500_ef56ab78",
      25,
      { kills: 3, deaths: 3, assists: 2 },
      [9, 11],
      null,
      [],
    ),
    recentMatch(
      "m_20261210_111000_cd34ef90",
      40,
      { kills: 6, deaths: 1, assists: 0 },
      [15, 6],
      {
        battleId: "VsHistoryDetail-2",
        playedAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
        mode: "REGULAR",
        rule: "Turf War",
        stage: "Scorch Gorge",
        weapon: "Splattershot Jr.",
        result: "WIN",
        duration: 180,
        kills: 6,
        deaths: 1,
        assists: 0,
        specials: 3,
      },
      [
        { field: "kills", local: 6, truth: 6, delta: 0, match: true },
        { field: "deaths", local: 1, truth: 1, delta: 0, match: true },
        { field: "assists", local: 0, truth: 0, delta: 0, match: true },
      ],
    ),
  ];

  let liveInfo = {
    platform: "darwin",
    supported: false,
    supportedDetail: "实时采集仅支持 Windows（DirectShow）；可用录像回放",
    denoPath: "/opt/homebrew/bin/deno",
    denoVersion: "deno 2.9.8",
    denoError: "",
    ffmpegPath: "",
    ffmpegVersion: "",
    ffmpegError: "未找到 ffmpeg，请在实时识别页一键下载或手动指定路径",
    ffmpegDownloadable: true,
    ffmpegDownloadSize: 19253088,
    ffmpegDownloadError: "",
    modelsReady: false,
    modelsBytes: 0,
    modelsTotal: 25343486,
    runtimeRoot: "/tmp/s3si-verify-data/runtime/live",
    scriptVersion: "0.6.1-verify",
    scriptError: "",
    logPath: "/tmp/s3si-verify-data/live.log",
    port: 8765,
    portAvailable: true,
    configuredSource: "OBS Virtual Camera",
    lanIPs: ["192.168.1.24", "10.0.0.9"],
  };

  let liveStatus = {
    state: "stopped",
    message: "",
    error: "",
    running: false,
    url: "http://127.0.0.1:8765/",
    replayUrl: "",
    port: 8765,
    sourceKind: "live",
    source: "OBS Virtual Camera",
    startedAt: "",
    uptimeSeconds: 0,
    clients: 0,
    obsRunning: false,
    mode: "",
    health: null,
    progress: null,
    modelsReady: false,
    modelsBytes: 0,
    modelsTotal: 25343486,
    logPath: "/tmp/s3si-verify-data/live.log",
    autoRestart: true,
    companionUrl: "",
    companionActive: false,
  };

  let liveLogs = [];
  const copiedTexts = [];

  const moduleDefaults = () => ({ x: 0, y: 0, scale: 1, visible: true });
  let liveLayout = {
    version: 1,
    modules: {
      score: moduleDefaults(),
      team: moduleDefaults(),
      victims: moduleDefaults(),
      chart: moduleDefaults(),
      multi: moduleDefaults(),
    },
    postMatchLingerSec: 15,
    chartStyle: "advantage",
  };
  // The harness injects the real overlay.html before the bundle boots.
  let liveOverlayHtml = "";
  const cloneLiveLayout = () => ({
    version: liveLayout.version,
    modules: Object.fromEntries(
      Object.entries(liveLayout.modules).map(([id, mod]) => [id, { ...mod }]),
    ),
    postMatchLingerSec: liveLayout.postMatchLingerSec ?? 15,
    chartStyle: liveLayout.chartStyle ?? "advantage",
  });

  // Shape of /healthz as consumed by the live page; patches may set only the
  // fields they care about, the rest stays at these safe defaults.
  const liveHealthDefaults = {
    active: false,
    error: "",
    battleId: 0,
    kills: 0,
    deaths: 0,
    assists: 0,
    aliveSelf: 0,
    aliveEnemy: 0,
    teamKills: 0,
    teamDeaths: 0,
    battleT: 0,
    timer: 0,
    hasTimer: false,
    fps: 0,
    scene: "",
    context: "",
    hmm: "",
    confidence: 0,
    lagMs: 0,
    processMs: 0,
    status: "",
    reason: "",
    frameBudgetMs: 0,
    targetFps: 0,
    fpsActual: 0,
    framesTotal: 0,
    lastFrameAgeMs: -1,
    captureDroppedFrames: 0,
    captureDropsRecent: 0,
    queueDepth: 0,
    queueMs: 0,
    droppedFrames: 0,
    layoutX: 0,
    layoutY: 0,
    hasLayout: false,
  };

  const nowMs = Date.now();
  const mkPlayer = (
    name,
    weaponId,
    weapon,
    kills,
    deaths,
    assists,
    specials,
    paint,
    myself = false,
  ) => ({
    name,
    isMyself: myself,
    weaponId,
    weapon,
    kills,
    deaths,
    assists,
    specials,
    paint,
  });
  const mkTeam = (judgement, paintRatio, score, players) => ({
    judgement,
    paintRatio,
    score,
    players,
  });
  const vsTeams = (my, win, turf) => {
    const myTeam = mkTeam(
      win ? "WIN" : "LOSE",
      turf ? (win ? 0.56 : 0.44) : null,
      turf ? null : (win ? 100 : 72),
      [
        mkPlayer(
          "Main Inkling",
          my.weaponId,
          my.weapon,
          my.kills,
          my.deaths,
          my.assists,
          my.specials,
          my.paint,
          true,
        ),
        mkPlayer("Inkling A", "40", "Splattershot", 6, 4, 1, 3, 780),
        mkPlayer("Inkling B", "50", ".52 Gal", 5, 5, 2, 2, 650),
        mkPlayer("Inkling C", "1000", "Carbon Roller", 4, 6, 3, 1, 540),
      ],
    );
    const other = mkTeam(
      win ? "LOSE" : "WIN",
      turf ? (win ? 0.44 : 0.56) : null,
      turf ? null : (win ? 72 : 100),
      [
        mkPlayer("Octo A", "30", "Aerospray MG", 5, 7, 1, 2, 600),
        mkPlayer("Octo B", "5010", "Splat Dualies", 4, 6, 2, 3, 570),
        mkPlayer("Octo C", "40", "Splattershot", 3, 5, 1, 1, 520),
        mkPlayer("Octo D", "1000", "Carbon Roller", 2, 6, 0, 2, 480),
      ],
    );
    return { myTeam, otherTeams: [other] };
  };
  const baseBattle = (index, overrides) => ({
    id: `battle-${index}`,
    kind: "VS",
    playedAt: new Date(nowMs - index * 3600_000).toISOString(),
    mode: "BANKARA",
    rule: "Splat Zones",
    ruleId: "VnNSdWxlLTE=",
    stage: "Scorch Gorge",
    stageId: "VnNTdGFnZS0x",
    result: "WIN",
    knockout: "NEITHER",
    duration: 180,
    kills: 7,
    deaths: 3,
    assists: 2,
    specials: 4,
    weapon: "Splattershot Jr.",
    weaponId: "10",
    grade: "",
    goldenEggs: 0,
    powerEggs: 0,
    boss: "",
    bossId: "",
    cleared: false,
    waves: 0,
    awards: ["区域达人"],
    myTeam: mkTeam("WIN", null, null, []),
    otherTeams: [],
    members: [],
    coopWaves: [],
    dangerRate: 0,
    jobScore: 0,
    jobRate: 0,
    ...overrides,
  });
  const sampleBattle = (index, overrides) => {
    const merged = baseBattle(index, overrides);
    if (merged.kind === "VS" && merged.myTeam.players.length === 0) {
      Object.assign(
        merged,
        vsTeams({
          weaponId: merged.weaponId,
          weapon: merged.weapon,
          kills: merged.kills,
          deaths: merged.deaths,
          assists: merged.assists,
          specials: merged.specials,
          paint: 820,
        }, merged.result === "WIN"),
      );
    }
    return merged;
  };
  let historyItems = [
    sampleBattle(0, {
      rule: "Splat Zones",
      ruleId: "VnNSdWxlLTE=",
      stage: "Scorch Gorge",
      stageId: "VnNTdGFnZS0x",
      result: "WIN",
      knockout: "WIN",
      kills: 9,
      deaths: 2,
      paint: 980,
      awards: ["区域达人", "墨汁达人"],
    }),
    sampleBattle(1, {
      mode: "REGULAR",
      rule: "Turf War",
      ruleId: "VnNSdWxlLTA=",
      stage: "MakoMart",
      stageId: "VnNTdGFnZS0xNQ==",
      result: "LOSE",
      knockout: "NEITHER",
      kills: 3,
      deaths: 6,
      weapon: "Aerospray MG",
      weaponId: "30",
      awards: [],
    }),
    sampleBattle(2, {
      mode: "X_MATCH",
      rule: "Tower Control",
      ruleId: "VnNSdWxlLTI=",
      stage: "Museum d'Alfonsino",
      stageId: "VnNTdGFnZS0xMQ==",
      result: "WIN",
      knockout: "NEITHER",
      kills: 8,
      deaths: 4,
      weapon: "Splat Dualies",
      weaponId: "5010",
      awards: ["塔楼达人"],
    }),
    sampleBattle(3, {
      kind: "COOP",
      mode: "REGULAR",
      rule: "REGULAR",
      stage: "Spawning Grounds",
      stageId: "Q29vcFN0YWdlLTE=",
      result: "CLEARED",
      cleared: true,
      waves: 0,
      kills: 0,
      deaths: 0,
      weapon: "Splattershot",
      weaponId: "",
      grade: "Profreshional +1",
      goldenEggs: 42,
      powerEggs: 860,
      boss: "King Salmonid",
      bossId: "Q29vcEVuZW15LTIz",
      awards: [],
      dangerRate: 1.33,
      jobScore: 245,
      jobRate: 1.2,
      members: [
        {
          name: "Main Inkling",
          weapon: "斯普拉射击枪",
          goldenEggs: 42,
          powerEggs: 860,
          rescues: 2,
          rescued: 1,
          defeated: 35,
        },
        {
          name: "Crew A",
          weapon: "碳纤维滚筒",
          goldenEggs: 28,
          powerEggs: 640,
          rescues: 1,
          rescued: 2,
          defeated: 22,
        },
        {
          name: "Crew B",
          weapon: "斯普拉双枪",
          goldenEggs: 31,
          powerEggs: 710,
          rescues: 3,
          rescued: 0,
          defeated: 28,
        },
        {
          name: "Crew C",
          weapon: ".52加仑",
          goldenEggs: 25,
          powerEggs: 590,
          rescues: 0,
          rescued: 2,
          defeated: 19,
        },
      ],
      coopWaves: [
        {
          number: 1,
          event: "",
          water: 1,
          delivered: 23,
          quota: 21,
          golden: 12,
        },
        {
          number: 2,
          event: "雾",
          water: 2,
          delivered: 25,
          quota: 23,
          golden: 14,
        },
        {
          number: 3,
          event: "",
          water: 0,
          delivered: 24,
          quota: 25,
          golden: 16,
        },
      ],
    }),
    sampleBattle(4, {
      mode: "REGULAR",
      rule: "Turf War",
      ruleId: "VnNSdWxlLTA=",
      stage: "Hammerhead Bridge",
      stageId: "VnNTdGFnZS0xMA==",
      result: "WIN",
      knockout: "NEITHER",
      kills: 5,
      deaths: 4,
      awards: [],
    }),
    sampleBattle(5, {
      mode: "BANKARA",
      rule: "Rainmaker",
      ruleId: "VnNSdWxlLTM=",
      stage: "Undertow Spillway",
      stageId: "VnNTdGFnZS00",
      result: "LOSE",
      knockout: "LOSE",
      kills: 2,
      deaths: 7,
      awards: [],
    }),
  ];

  const handlers = {
    "S3SI.AppInfo": () => ({ ...appInfo }),
    "S3SI.Profiles": () => cloneProfiles(),
    "S3SI.Runtime": () => ({ ...runtimeView }),
    "S3SI.Logs": () => [],
    "S3SI.UploadProgress": (id) =>
      uploadProgress.get(id) ?? {
        profileId: id,
        phase: "",
        target: "",
        current: 0,
        total: 0,
        percent: 0,
        message: "",
        active: false,
        updatedAt: "",
      },
    "S3SI.History": (id, limit) => {
      const profile = profiles.find((p) => p.id === id);
      const enabled = Boolean(
        profile && (profile.exporters || []).includes("file"),
      );
      return {
        items: enabled ? historyItems.slice(0, Math.max(1, limit)) : [],
        total: enabled ? historyItems.length : 0,
        exportPath: `/tmp/s3si-verify-data/profiles/${id}/export`,
      };
    },
    "S3SI.SaveProfile": (input) => {
      const index = profiles.findIndex((p) => p.id === input.id);
      if (index < 0) throw new Error("profile 不存在");
      // Settings stay editable while a run is active; the backend merges the
      // change into profile.json so the running upload keeps its own writes.
      const next = {
        ...profiles[index],
        name: input.name,
        enabled: input.enabled,
        intervalMinutes: input.intervalMinutes,
        exporters: input.exporters
          ? input.exporters.slice()
          : profiles[index].exporters,
        userLang: input.userLang,
        nxapiClientId: input.nxapiClientId,
        statInkApiKey: input.statInkApiKey,
        splashcatApiKey: input.splashcatApiKey,
        tokenFile: input.tokenFile,
        fileExportPath: input.fileExportPath,
        cacheDir: input.cacheDir,
      };
      next.setupError = computeSetupError(next);
      profiles[index] = next;
      broadcastProfiles();
      return { ...next };
    },
    "S3SI.CancelRun": (id) => {
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return;
      profile.running = false;
      broadcastProfiles();
    },
    "S3SI.SetLanguage": (lang) => {
      runtimeView = {
        ...runtimeView,
        languagePreference: lang,
        language: lang === "system" ? "zh-CN" : lang,
      };
      emit("runtime:changed", { ...runtimeView });
    },
    "S3SI.LiveStatus": () => ({ ...liveStatus }),
    "S3SI.LiveMatches": () => liveMatches.map((item) => ({ ...item })),
    "S3SI.MatchDataSettings": () => ({ ...matchDataSettings }),
    "S3SI.SaveMatchDataSettings": (input) => {
      matchDataSettings = { ...matchDataSettings, ...input };
      liveSettings = { ...liveSettings, ...matchDataSettings };
      return { ...matchDataSettings };
    },
    "S3SI.SetExperienceProgramConsent": (consent) => {
      matchDataSettings = {
        ...matchDataSettings,
        experienceProgramConsent: consent,
      };
      liveSettings = { ...liveSettings, experienceProgramConsent: consent };
      return { ...matchDataSettings };
    },
    "S3SI.PickRecordingDir": () => "/tmp/s3si-verify-recordings",
    "S3SI.SubmitMatchFeedback": (input) => {
      liveMatches = liveMatches.map((item) =>
        item.sampleId === input.sampleId
          ? { ...item, feedbackAt: new Date().toISOString() }
          : item
      );
      return { sampleId: input.sampleId, status: "stored" };
    },
    "S3SI.LiveSettings": () => ({ ...liveSettings }),
    "S3SI.LiveLayout": () => cloneLiveLayout(),
    "S3SI.SaveLiveLayout": (input) => {
      liveLayout = {
        version: 1,
        modules: Object.fromEntries(
          Object.entries(input.modules || {}).map((
            [id, mod],
          ) => [id, { ...mod }]),
        ),
        postMatchLingerSec: input.postMatchLingerSec ?? 15,
        chartStyle: input.chartStyle ?? "advantage",
      };
      return cloneLiveLayout();
    },
    "S3SI.LiveOverlayHTML": () =>
      liveOverlayHtml || String(globalThis.__VERIFY_OVERLAY_HTML || ""),
    "S3SI.SaveLiveSettings": (input) => {
      const next = { ...liveSettings, ...input };
      // Mirrors Go normalizeLiveSettings: enabling without a token mints one.
      if (next.lanCompanion && !next.lanToken) {
        next.lanToken = "m4k7q2xd";
      }
      liveSettings = next;
      liveInfo = { ...liveInfo, port: liveSettings.port };
      liveStatus = {
        ...liveStatus,
        port: liveSettings.port,
        url: `http://127.0.0.1:${liveSettings.port}/`,
        replayUrl: liveStatus.running && liveSettings.sourceKind === "file"
          ? `http://127.0.0.1:${liveSettings.port}/player`
          : "",
        sourceKind: liveSettings.sourceKind,
        source: liveSettings.sourceKind === "file"
          ? liveSettings.file
          : liveSettings.source,
        autoRestart: liveSettings.autoRestart,
        companionUrl: liveSettings.lanCompanion
          ? `http://${
            liveSettings.lanIP || "192.168.1.24"
          }:${liveSettings.port}/companion?t=${liveSettings.lanToken}`
          : "",
        companionActive: liveStatus.companionActive &&
          liveSettings.lanCompanion,
      };
      emit("live:changed", { ...liveStatus });
      return { ...liveSettings };
    },
    "S3SI.LiveInfo": () => ({ ...liveInfo }),
    "S3SI.LiveSources": () => [
      { name: "OBS Virtual Camera", kind: "video" },
      { name: "Elgato HD60 X", kind: "video" },
    ],
    "S3SI.LiveLogs": () => liveLogs.slice(),
    "S3SI.ClearLiveLogs": () => {
      liveLogs = [];
    },
    "S3SI.PrepareFFmpeg": () => {
      liveStatus = {
        ...liveStatus,
        state: "preparing",
        running: true,
        message: "正在准备 ffmpeg",
        progress: { label: "ffmpeg", done: 9600000, total: 19253088 },
      };
      emit("live:changed", { ...liveStatus });
    },
    "S3SI.PrepareLive": () => {
      liveStatus = {
        ...liveStatus,
        state: "preparing",
        running: true,
        message: "正在准备实时识别",
        progress: {
          label: "context_mnv3s_512.onnx (1/5)",
          done: 5200000,
          total: 25343486,
        },
      };
      emit("live:changed", { ...liveStatus });
    },
    "S3SI.StartLive": () => {
      const replayUrl = liveSettings.sourceKind === "file"
        ? `http://127.0.0.1:${liveSettings.port}/player`
        : "";
      liveStatus = {
        ...liveStatus,
        state: "starting",
        running: true,
        message: "正在启动实时识别",
        error: "",
        sourceKind: liveSettings.sourceKind,
        replayUrl,
        companionActive: liveSettings.lanCompanion,
      };
      emit("live:changed", { ...liveStatus });
    },
    "S3SI.StopLive": () => {
      liveStatus = {
        ...liveStatus,
        state: "stopped",
        running: false,
        message: "已停止",
        error: "",
        health: null,
        progress: null,
        clients: 0,
        replayUrl: "",
        companionActive: false,
      };
      emit("live:changed", { ...liveStatus });
    },
    "S3SI.CopyText": (text) => {
      copiedTexts.push(String(text));
    },
    "S3SI.OpenLiveURL": () => {},
    "S3SI.OpenReplayURL": () => {},
    "S3SI.OpenLiveLog": () => {},
    "S3SI.PickLiveFile": () => "/tmp/sample-splatoon3-battle.mp4",
    "S3SI.PickFFmpegFile": () => "/opt/homebrew/bin/ffmpeg",
  };

  globalThis.mygo = {
    locale: "zh-CN",
    dir: "ltr",
    preferences: { theme: "dark" },
    windowActive: true,
    call(method, ...args) {
      return this.callWith(method, args);
    },
    callWith(method, args = []) {
      calls.push({ method, args, at: Date.now() });
      const fn = handlers[method];
      if (!fn) {
        return Promise.resolve(undefined);
      }
      try {
        return Promise.resolve(fn(...args));
      } catch (err) {
        return Promise.reject(err);
      }
    },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
      return () => listeners.get(name)?.delete(listener);
    },
    once(name, listener) {
      const off = this.on(name, (payload) => {
        off();
        listener(payload);
      });
      return off;
    },
    window: {
      minimize: () => Promise.resolve(),
      maximize: () => Promise.resolve(),
      unmaximize: () => Promise.resolve(),
      toggleMaximize: () => Promise.resolve(),
      isMaximized: () => Promise.resolve(false),
      isMinimized: () => Promise.resolve(false),
      toggleFullScreen: () => Promise.resolve(),
      setFullScreen: () => Promise.resolve(),
      isFullScreen: () => Promise.resolve(false),
      close: () => Promise.resolve(),
      setTitle: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      isFocused: () => Promise.resolve(true),
      setSize: () => Promise.resolve(),
      setPosition: () => Promise.resolve(),
      center: () => Promise.resolve(),
      setAlwaysOnTop: () => Promise.resolve(),
      isAlwaysOnTop: () => Promise.resolve(false),
      getBounds: () =>
        Promise.resolve({ x: 0, y: 0, width: 1280, height: 860 }),
    },
  };

  globalThis.__verifyBridge = {
    getCalls: () => calls.slice(),
    clearCalls: () => {
      calls.length = 0;
    },
    getCopiedTexts: () => copiedTexts.slice(),
    getLiveSettings: () => ({ ...liveSettings }),
    setLiveSettings: (patch) => {
      liveSettings = { ...liveSettings, ...patch };
      liveStatus = {
        ...liveStatus,
        url: `http://127.0.0.1:${liveSettings.port}/`,
        port: liveSettings.port,
      };
      return { ...liveSettings };
    },
    getLiveStatus: () => ({ ...liveStatus }),
    getLiveLayout: () => cloneLiveLayout(),
    getLiveOverlayHtml: () => liveOverlayHtml,
    setLiveLayout: (layout) => {
      liveLayout = {
        version: 1,
        modules: Object.fromEntries(
          Object.entries(layout.modules || {}).map((
            [id, mod],
          ) => [id, { ...mod }]),
        ),
      };
    },
    setLiveOverlayHtml: (html) => {
      liveOverlayHtml = String(html);
    },
    getProfiles: () => cloneProfiles(),
    setHistory: (items) => {
      historyItems = Array.isArray(items) ? items.slice() : [];
    },
    setProfileRunning: (id, running) => {
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return false;
      profile.running = running;
      broadcastProfiles();
      return true;
    },
    setUploadProgress: (progress) => {
      uploadProgress.set(progress.profileId, { ...progress });
      emit("upload:progress", { ...progress });
    },
    setLiveInfo: (patch) => {
      liveInfo = { ...liveInfo, ...patch };
    },
    setLiveMatches: (items) => {
      liveMatches = Array.isArray(items)
        ? items.map((item) => ({ ...item }))
        : [];
    },
    getLiveMatches: () => liveMatches.map((item) => ({ ...item })),
    setLiveStatus: (patch) => {
      liveStatus = { ...liveStatus, ...patch };
      if (patch && patch.health) {
        liveStatus.health = { ...liveHealthDefaults, ...patch.health };
      }
      emit("live:changed", { ...liveStatus });
    },
    pushLiveLog: (stream, text) => {
      const entry = {
        profileId: "live",
        at: new Date().toISOString(),
        stream,
        text,
      };
      liveLogs.push(entry);
      emit("live:log", entry);
    },
    setLanguage: (lang) => {
      runtimeView = {
        ...runtimeView,
        language: lang,
        languagePreference: lang,
      };
      emit("runtime:changed", { ...runtimeView });
    },
    emit,
  };
})();
