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
      exporters: ["stat.ink"],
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
  ];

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
  };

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
  };

  let liveStatus = {
    state: "stopped",
    message: "",
    error: "",
    running: false,
    url: "http://127.0.0.1:8765/",
    port: 8765,
    sourceKind: "live",
    source: "OBS Virtual Camera",
    startedAt: "",
    uptimeSeconds: 0,
    clients: 0,
    mode: "",
    health: null,
    progress: null,
    modelsReady: false,
    modelsBytes: 0,
    modelsTotal: 25343486,
    logPath: "/tmp/s3si-verify-data/live.log",
    autoRestart: true,
  };

  let liveLogs = [];
  const copiedTexts = [];

  const handlers = {
    "S3SI.AppInfo": () => ({ ...appInfo }),
    "S3SI.Profiles": () => profiles.map((p) => ({ ...p })),
    "S3SI.Runtime": () => ({ ...runtimeView }),
    "S3SI.Logs": () => [],
    "S3SI.SetLanguage": (lang) => {
      runtimeView = {
        ...runtimeView,
        languagePreference: lang,
        language: lang === "system" ? "zh-CN" : lang,
      };
      emit("runtime:changed", { ...runtimeView });
    },
    "S3SI.LiveStatus": () => ({ ...liveStatus }),
    "S3SI.LiveSettings": () => ({ ...liveSettings }),
    "S3SI.SaveLiveSettings": (input) => {
      liveSettings = { ...liveSettings, ...input };
      liveInfo = { ...liveInfo, port: liveSettings.port };
      liveStatus = {
        ...liveStatus,
        port: liveSettings.port,
        url: `http://127.0.0.1:${liveSettings.port}/`,
        sourceKind: liveSettings.sourceKind,
        source: liveSettings.sourceKind === "file"
          ? liveSettings.file
          : liveSettings.source,
        autoRestart: liveSettings.autoRestart,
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
      liveStatus = {
        ...liveStatus,
        state: "starting",
        running: true,
        message: "正在启动实时识别",
        error: "",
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
      };
      emit("live:changed", { ...liveStatus });
    },
    "S3SI.CopyText": (text) => {
      copiedTexts.push(String(text));
    },
    "S3SI.OpenLiveURL": () => {},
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
    setLiveInfo: (patch) => {
      liveInfo = { ...liveInfo, ...patch };
    },
    setLiveStatus: (patch) => {
      liveStatus = { ...liveStatus, ...patch };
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
