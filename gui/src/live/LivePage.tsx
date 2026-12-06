import { useCallback, useRef, useState } from "react";
import {
  S3SI,
  events,
  type LiveInfo,
  type LiveSettings,
  type LiveSource,
  type LiveStatus,
  type LogEntry,
} from "../mygo";
import { t, tb } from "../i18n";
import {
  useDebouncedTask,
  useMountTask,
  useMyGoEvent,
  useStickToBottom,
} from "../framework/hooks";
import { cls, errText, fmtClock } from "../utils/format";
import { Icon } from "../components/icons";
import { Spinner, StatCard, StatusDot, Toggle } from "../components/ui";
import type { Toast } from "../profiles/model";
import { baseName, fmtBytes, fmtLiveDuration, liveStateLabel, liveTone } from "./model";

const MODELS_PROGRESS_LABELS = new Set(["ffmpeg", "ffmpeg-extract", "运行时组件"]);

export function LivePage({
  status,
  notify,
}: {
  status: LiveStatus | null;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [settings, setSettings] = useState<LiveSettings | null>(null);
  const [info, setInfo] = useState<LiveInfo | null>(null);
  const [sources, setSources] = useState<LiveSource[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [sourcesBusy, setSourcesBusy] = useState(false);
  const [portDraft, setPortDraft] = useState("8765");
  const [offsetXDraft, setOffsetXDraft] = useState("0");
  const [offsetYDraft, setOffsetYDraft] = useState("0");
  const [stick, setStick] = useState(true);
  const logRef = useRef<HTMLDivElement | null>(null);
  const ffmpegDownloading = useRef(false);
  const lastState = useRef(status?.state);

  const refreshInfo = useCallback(async () => {
    try {
      setInfo(await S3SI.liveInfo());
    } catch {
      // The preflight card keeps the last known values.
    }
  }, []);

  const loadSources = useCallback(async (force: boolean) => {
    setSourcesBusy(true);
    try {
      setSources(await S3SI.liveSources(force));
    } catch (err) {
      if (force) notify("error", errText(err));
    } finally {
      setSourcesBusy(false);
    }
  }, [notify]);

  const save = useDebouncedTask<LiveSettings>(400, async (next) => {
    try {
      await S3SI.saveLiveSettings(next);
      await refreshInfo();
    } catch (err) {
      notify("error", errText(err));
    }
  });

  const applySettings = (next: LiveSettings) => {
    setSettings(next);
    setPortDraft(String(next.port));
    setOffsetXDraft(String(next.offsetX));
    setOffsetYDraft(String(next.offsetY));
  };

  useMountTask(async (signal) => {
    try {
      const [saved, preflight, history] = await Promise.all([
        S3SI.liveSettings(),
        S3SI.liveInfo(),
        S3SI.liveLogs(600),
      ]);
      if (signal.aborted) return;
      applySettings(saved);
      setInfo(preflight);
      setLogs(history);
      if (preflight.supported && preflight.ffmpegPath) void loadSources(false);
    } catch (err) {
      if (!signal.aborted) notify("error", errText(err));
    }
  });

  useMyGoEvent(events.liveLog, (entry) => {
    setLogs((list) => [...list.slice(-599), entry]);
  });

  useMyGoEvent(events.liveChanged, (next) => {
    if (lastState.current !== next.state) {
      lastState.current = next.state;
      void refreshInfo();
    }
    if (!ffmpegDownloading.current) return;
    if (next.state !== "stopped" && next.state !== "error") return;
    ffmpegDownloading.current = false;
    // The backend stores the managed ffmpeg path in live.json. Cancel any
    // pending debounced save so it cannot overwrite the managed path with the
    // value captured before the download started.
    save.cancel();
    void S3SI.liveSettings()
      .then((saved) => {
        setSettings((current) => (current ? { ...current, ffmpegPath: saved.ffmpegPath } : saved));
      })
      .catch(() => undefined);
    void refreshInfo();
    void loadSources(false);
  });

  useStickToBottom(logRef, stick, logs);

  const update = <K extends keyof LiveSettings>(key: K, value: LiveSettings[K]) => {
    if (!settings) return;
    const next = { ...settings, [key]: value };
    setSettings(next);
    save.schedule(next);
  };

  const commitPort = () => {
    if (!settings) return;
    const value = Number(portDraft);
    if (Number.isFinite(value) && value >= 1024 && value <= 65535) {
      update("port", Math.round(value));
      setPortDraft(String(Math.round(value)));
    } else {
      setPortDraft(String(settings.port));
    }
  };

  const commitOffset = (
    key: "offsetX" | "offsetY",
    draft: string,
    setDraft: (value: string) => void,
  ) => {
    if (!settings) return;
    const text = draft.trim();
    if (text === "" || text === "-") {
      update(key, 0);
      setDraft("0");
      return;
    }
    const value = Number(text);
    if (!Number.isFinite(value)) {
      setDraft(String(settings[key]));
      return;
    }
    const clamped = Math.max(-400, Math.min(400, Math.round(value)));
    update(key, clamped);
    setDraft(String(clamped));
  };

  const act = async (fn: () => Promise<unknown>, success?: string) => {
    try {
      await fn();
      if (success) notify("success", success);
    } catch (err) {
      notify("error", errText(err));
    }
  };

  const start = async () => {
    if (!settings) return;
    if (settings.sourceKind === "live" && !settings.source.trim()) {
      notify("error", t("live.config.sourceRequired"));
      return;
    }
    if (settings.sourceKind === "file" && !settings.file.trim()) {
      notify("error", t("live.config.fileRequired"));
      return;
    }
    setBusy("start");
    save.cancel();
    try {
      const saved = await S3SI.saveLiveSettings(settings);
      applySettings(saved);
      await S3SI.startLive();
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy("stop");
    try {
      await S3SI.stopLive();
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const prepare = async (force: boolean) => {
    if (!settings) return;
    setBusy("prepare");
    save.cancel();
    try {
      await S3SI.saveLiveSettings(settings);
      await S3SI.prepareLive(force);
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const pickFile = async () => {
    try {
      const path = await S3SI.pickLiveFile();
      if (path) update("file", path);
    } catch (err) {
      const message = errText(err);
      if (!/取消|cancel/i.test(message)) notify("error", message);
    }
  };

  const downloadFFmpeg = async (force: boolean) => {
    if (!settings) return;
    setBusy("ffmpeg");
    save.cancel();
    ffmpegDownloading.current = true;
    try {
      await S3SI.saveLiveSettings(settings);
      await S3SI.prepareFFmpeg(force);
    } catch (err) {
      ffmpegDownloading.current = false;
      notify("error", errText(err));
    } finally {
      setBusy(null);
    }
  };

  const pickFFmpeg = async () => {
    if (!settings) return;
    try {
      const path = await S3SI.pickFFmpegFile();
      if (!path) return;
      save.cancel();
      const next = { ...settings, ffmpegPath: path };
      setSettings(next);
      await S3SI.saveLiveSettings(next);
      await refreshInfo();
    } catch (err) {
      const message = errText(err);
      if (!/取消|cancel/i.test(message)) notify("error", message);
    }
  };

  const state = status?.state ?? "stopped";
  const h = status?.health ?? null;
  const tone = h?.error ? "warn" : liveTone(state);
  const running = status?.running ?? false;
  const port = status?.port ?? settings?.port ?? 8765;
  const url = status?.url || `http://127.0.0.1:${port}/`;
  const modelsReady = status?.modelsReady ?? info?.modelsReady ?? false;
  const modelsDone = status?.modelsBytes ?? info?.modelsBytes ?? 0;
  const modelsTotal = status?.modelsTotal ?? info?.modelsTotal ?? 0;
  const progress = status?.progress ?? null;
  const modelsDownload = state === "preparing" &&
      progress !== null &&
      progress.total > 0 &&
      !MODELS_PROGRESS_LABELS.has(progress.label)
    ? progress
    : null;
  const shownModelsDone = modelsDownload ? modelsDownload.done : modelsDone;
  const shownModelsTotal = modelsDownload ? modelsDownload.total : modelsTotal;
  const progressPct = progress && progress.total > 0
    ? Math.min(100, Math.round((progress.done / progress.total) * 100))
    : null;
  const progressLabel = progress?.label === "运行时组件"
    ? t("live.progress.runtime")
    : progress?.label === "ffmpeg"
      ? t("live.progress.ffmpeg")
      : progress?.label === "ffmpeg-extract"
        ? t("live.progress.ffmpeg-extract")
        : progress?.label || t("live.progress.preparing");
  const kind = settings?.sourceKind ?? "live";
  const effectiveKind = running && status ? status.sourceKind : kind;
  const sourceValue = running && status?.source
    ? effectiveKind === "file" ? baseName(status.source) : status.source
    : kind === "live"
      ? settings?.source ?? ""
      : settings?.file ? baseName(settings.file) : "";
  const sourceOk = kind === "live"
    ? !!sourceValue.trim() && (info?.supported ?? false)
    : !!sourceValue;
  const visibleLogs = logs.filter((entry) => !entry.text.startsWith("[models] progress "));

  const checks = [
    {
      key: "deno",
      ok: !!info?.denoPath && !info.denoError,
      label: t("live.checks.deno"),
      value: info?.denoVersion || (info?.denoError ? tb(info.denoError) : "—"),
    },
    {
      key: "ffmpeg",
      ok: !!info?.ffmpegPath,
      label: t("live.checks.ffmpeg"),
      value: info?.ffmpegVersion || (info?.ffmpegError ? tb(info.ffmpegError) : "—"),
    },
    {
      key: "models",
      ok: modelsReady,
      label: t("live.checks.models"),
      value: modelsReady
        ? t("live.checks.modelsReady")
        : t("live.checks.modelsValue", {
          done: fmtBytes(shownModelsDone),
          total: fmtBytes(shownModelsTotal),
        }),
    },
    {
      key: "source",
      ok: sourceOk,
      label: t("live.checks.source"),
      value: sourceValue || t("live.checks.missing"),
    },
    {
      key: "port",
      ok: running || !!info?.portAvailable,
      label: t("live.checks.port"),
      value: running
        ? t("live.checks.ok")
        : info?.portAvailable ? t("live.checks.free") : t("live.checks.busy"),
    },
    {
      key: "script",
      ok: !!info?.scriptVersion && !info?.scriptError,
      label: t("live.checks.script"),
      value: info?.scriptVersion || (info?.scriptError ? tb(info.scriptError) : "—"),
    },
  ];

  return (
    <div className="live-page">
      <section className={cls("live-hero", `tone-${tone}`)}>
        <div className="live-hero-text">
          <span className="eyebrow">
            <StatusDot tone={tone} />
            {liveStateLabel(state)}
          </span>
          <h2>
            {h?.error
              ? tb(h.error)
              : state === "running" && h?.active
                ? t("live.stat.battleHint", { context: h.context || "—", hmm: h.hmm || "—" })
                : status?.error
                ? tb(status.error)
                : status?.message
                  ? tb(status.message)
                  : t("live.title")}
          </h2>
          <p className="live-hero-sub">
            {effectiveKind === "live" ? t("live.mode.live") : t("live.mode.file")}
            <span className="dot-sep">·</span>
            {t("live.sourceLine", { source: sourceValue || "—", port })}
            {running && status ? (
              <>
                <span className="dot-sep">·</span>
                {t("live.uptime", { time: fmtLiveDuration(status.uptimeSeconds) })}
              </>
            ) : null}
          </p>
        </div>
        <div className="live-hero-actions">
          {running ? (
            <button type="button" className="btn danger" onClick={() => void stop()} disabled={busy !== null}>
              {busy === "stop" ? <Spinner /> : <Icon name="pause" />}
              {busy === "stop" ? t("live.stopping") : t("live.stop")}
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              onClick={() => void start()}
              disabled={busy !== null || state === "preparing" || (kind === "live" && !!info && !info.supported)}
              title={kind === "live" && info && !info.supported ? t("live.config.unsupported") : undefined}
            >
              {busy === "start" || state === "preparing" ? <Spinner /> : <Icon name="play" />}
              {busy === "start" || state === "preparing" ? t("live.starting") : t("live.start")}
            </button>
          )}
          <button type="button" className="btn ghost" onClick={() => void act(refreshInfo)} disabled={busy !== null}>
            <Icon name="refresh" />
            {t("live.refresh")}
          </button>
        </div>
      </section>

      {progress ? (
        <section className="card live-progress-card">
          <div className="live-progress-head">
            <span>
              {progressLabel}
              {progress.total > 0 ? ` · ${t("live.progress.bytes", {
                done: fmtBytes(progress.done),
                total: fmtBytes(progress.total),
              })}` : ""}
            </span>
            <strong>{progressPct !== null ? `${progressPct}%` : ""}</strong>
          </div>
          <div className={cls("live-progress-bar", progressPct === null && "indeterminate")}>
            <span style={progressPct !== null ? { width: `${progressPct}%` } : undefined} />
          </div>
        </section>
      ) : null}

      <section className="card live-url-card">
        <div className="live-url-main">
          <span className="live-url-label">{t("live.urlLabel")}</span>
          <code className="live-url">{url}</code>
          <small>{t("live.urlHint")}</small>
        </div>
        <div className="live-url-actions">
          <button
            type="button"
            className="btn small"
            onClick={() => void (async () => {
              try {
                await S3SI.copyText(url);
                notify("success", t("live.copied"));
              } catch (err) {
                try {
                  await navigator.clipboard.writeText(url);
                  notify("success", t("live.copied"));
                } catch {
                  notify("error", t("live.copyFailed", { error: errText(err) }));
                }
              }
            })()}
          >
            <Icon name="copy" size={15} />
            {t("live.copyUrl")}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => void act(() => S3SI.openLiveURL())}
            disabled={!running}
          >
            <Icon name="external" size={15} />
            {t("live.openPreview")}
          </button>
        </div>
      </section>

      <section className="live-checks">
        {checks.map((check) => (
          <div key={check.key} className={cls("live-check", check.ok ? "ok" : "warn")}>
            <StatusDot tone={check.ok ? "ok" : "warn"} />
            <div>
              <span>{check.label}</span>
              <strong title={check.value}>{check.value}</strong>
            </div>
          </div>
        ))}
      </section>

      {info && !info.ffmpegPath ? (
        <section className="card live-dependency">
          <div className="live-dependency-icon">
            <Icon name="download" size={20} />
          </div>
          <div className="live-dependency-text">
            <strong>{t("live.ffmpeg.missingTitle")}</strong>
            <p>
              {info.ffmpegDownloadable
                ? t("live.ffmpeg.missingHint", { size: fmtBytes(info.ffmpegDownloadSize) })
                : tb(info.ffmpegDownloadError || info.ffmpegError || "")}
            </p>
            <small>{t("live.ffmpeg.license")}</small>
          </div>
          <div className="live-dependency-actions">
            {info.ffmpegDownloadable ? (
              <button
                type="button"
                className="btn small primary"
                onClick={() => void downloadFFmpeg(false)}
                disabled={busy !== null || running}
              >
                {busy === "ffmpeg" ? <Spinner size={14} /> : <Icon name="download" size={15} />}
                {t("live.ffmpeg.download")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn small ghost"
              onClick={() => void pickFFmpeg()}
              disabled={busy !== null || running}
            >
              <Icon name="folder" size={15} />
              {t("live.ffmpeg.pick")}
            </button>
          </div>
        </section>
      ) : null}

      <div className="stat-grid live-stat-grid">
        <StatCard
          label={t("live.stat.kd")}
          value={h ? `${h.kills}/${h.deaths}` : t("live.stat.none")}
          hint={h?.active ? t("live.stat.battleHint", { context: h.context || "—", hmm: h.hmm || "—" }) : t("live.stat.waitingBattle")}
          tone={h?.active ? "ok" : "idle"}
        />
        <StatCard
          label={t("live.stat.teamKd")}
          value={h ? `${h.teamKills}/${h.teamDeaths}` : t("live.stat.none")}
          hint={settings?.team ? t("live.config.teamHint") : t("live.stat.teamKdOff")}
          tone="info"
        />
        <StatCard
          label={t("live.stat.alive")}
          value={h ? `${h.aliveSelf} / ${h.aliveEnemy}` : t("live.stat.none")}
          hint={h?.scene || t("live.stat.waitingBattle")}
          tone="idle"
        />
        <StatCard
          label={t("live.stat.battleTime")}
          value={h?.active ? fmtLiveDuration(h.hasTimer ? h.timer : h.battleT) : t("live.stat.waitingBattle")}
          hint={h?.active
            ? `${fmtLiveDuration(h.battleT)}${h.scene ? ` · ${h.scene}` : ""}`
            : ""}
          tone="info"
        />
        <StatCard
          label={t("live.stat.lag")}
          value={h ? `${Math.round(h.lagMs)} ms` : t("live.stat.none")}
          hint={h ? t("live.stat.lagHint", { ms: Math.round(h.lagMs) }) : ""}
          tone={h && h.lagMs > 500 ? "idle" : "ok"}
        />
        <StatCard
          label={t("live.stat.process")}
          value={h ? `${Math.round(h.processMs)} ms` : t("live.stat.none")}
          hint={t("live.stat.processHint")}
          tone={h && h.processMs > 100 ? "idle" : "info"}
        />
        <StatCard
          label={t("live.stat.dropped")}
          value={h ? String(h.droppedFrames) : t("live.stat.none")}
          hint={t("live.stat.droppedHint")}
          tone="idle"
        />
        <StatCard
          label={t("live.stat.clients")}
          value={String(status?.clients ?? 0)}
          hint={t("live.stat.clientsHint", { count: status?.clients ?? 0 })}
          tone={(status?.clients ?? 0) > 0 ? "ok" : "idle"}
        />
      </div>

      <div className="live-grid">
        <section className="card form-card live-config">
          <div className="card-head">
            <div>
              <h3>{t("live.config.title")}</h3>
              <p className="card-hint">{t("live.config.saveHint")}</p>
            </div>
          </div>

          {settings ? (
            <>
              <div className="form-grid">
                <div className="field">
                  <span>{t("live.config.sourceKind")}</span>
                  <div className="live-segment">
                    <button
                      type="button"
                      className={cls("segment", kind === "live" && "active")}
                      onClick={() => update("sourceKind", "live")}
                    >
                      {t("live.mode.live")}
                    </button>
                    <button
                      type="button"
                      className={cls("segment", kind === "file" && "active")}
                      onClick={() => update("sourceKind", "file")}
                    >
                      {t("live.mode.file")}
                    </button>
                  </div>
                </div>
                <label className="field">
                  <span>{t("live.config.port")}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={portDraft}
                    onChange={(e) => {
                      const value = e.target.value;
                      setPortDraft(value);
                      const port = Number(value);
                      if (Number.isFinite(port) && port >= 1024 && port <= 65535) {
                        update("port", Math.round(port));
                      }
                    }}
                    onBlur={commitPort}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                    }}
                  />
                </label>
              </div>

              {kind === "live" ? (
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.source")}</span>
                    <div className="live-input-row">
                      <input
                        list="live-capture-sources"
                        value={settings.source}
                        onChange={(e) => update("source", e.target.value)}
                        placeholder={t("live.config.sourcePlaceholder")}
                      />
                      <datalist id="live-capture-sources">
                        {sources.map((source) => (
                          <option key={source.name} value={source.name} />
                        ))}
                      </datalist>
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => void loadSources(true)}
                        disabled={sourcesBusy || !info?.supported}
                      >
                        {sourcesBusy ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
                        {t("live.config.refreshSources")}
                      </button>
                    </div>
                    {info && !info.supported ? <small>{t("live.config.unsupported")}</small> : null}
                  </label>
                </div>
              ) : (
                <>
                  <div className="form-grid">
                    <label className="field">
                      <span>{t("live.config.file")}</span>
                      <div className="live-input-row">
                        <input
                          type="text"
                          value={settings.file}
                          onChange={(e) => update("file", e.target.value)}
                          placeholder="C:\\recordings\\battle.mkv"
                          spellCheck={false}
                        />
                        <button type="button" className="btn small" onClick={() => void pickFile()}>
                          <Icon name="folder" size={15} />
                          {t("live.config.pickFile")}
                        </button>
                      </div>
                    </label>
                  </div>
                  <div className="live-toggle-grid">
                    <div className="field">
                      <span>{t("live.config.loop")}</span>
                      <div className="switch-row">
                        <Toggle checked={settings.loop} onChange={(v) => update("loop", v)} label={t("live.config.loop")} />
                      </div>
                    </div>
                    <div className="field">
                      <span>{t("live.config.realtime")}</span>
                      <div className="switch-row">
                        <Toggle checked={settings.realtime} onChange={(v) => update("realtime", v)} label={t("live.config.realtime")} />
                      </div>
                    </div>
                  </div>
                </>
              )}

              <div className="form-grid">
                <label className="field">
                  <span>{t("live.config.fps")}</span>
                  <select value={settings.fps} onChange={(e) => update("fps", Number(e.target.value) || 10)}>
                    {[5, 10, 15, 20].map((fps) => (
                      <option key={fps} value={fps}>{fps} fps</option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="live-toggle-grid">
                <div className="field">
                  <span>{t("live.config.autoLayout")}</span>
                  <div className="switch-row">
                    <Toggle
                      checked={settings.autoLayout}
                      onChange={(v) => update("autoLayout", v)}
                      label={t("live.config.autoLayout")}
                    />
                    <small>{t("live.config.autoLayoutHint")}</small>
                  </div>
                </div>
                <div className="field">
                  <span>{t("live.config.team")}</span>
                  <div className="switch-row">
                    <Toggle checked={settings.team} onChange={(v) => update("team", v)} label={t("live.config.team")} />
                    <small>{t("live.config.teamHint")}</small>
                  </div>
                </div>
                <div className="field">
                  <span>{t("live.config.llm")}</span>
                  <div className="switch-row">
                    <Toggle checked={settings.llm} onChange={(v) => update("llm", v)} label={t("live.config.llm")} />
                    <small>{t("live.config.llmHint")}</small>
                  </div>
                </div>
              </div>

              {settings.llm ? (
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.llmUrl")}</span>
                    <input
                      type="text"
                      value={settings.llmUrl}
                      onChange={(e) => update("llmUrl", e.target.value)}
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>{t("live.config.llmModel")}</span>
                    <input
                      type="text"
                      value={settings.llmModel}
                      onChange={(e) => update("llmModel", e.target.value)}
                      spellCheck={false}
                    />
                  </label>
                </div>
              ) : null}

              {!settings.autoLayout ? (
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.offset")} dx</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={offsetXDraft}
                      onChange={(e) => {
                        const value = e.target.value;
                        setOffsetXDraft(value);
                        const n = Number(value);
                        if (value.trim() !== "" && value.trim() !== "-" && Number.isFinite(n)) {
                          update("offsetX", Math.max(-400, Math.min(400, Math.round(n))));
                        }
                      }}
                      onBlur={() => commitOffset("offsetX", offsetXDraft, setOffsetXDraft)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>{t("live.config.offset")} dy</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={offsetYDraft}
                      onChange={(e) => {
                        const value = e.target.value;
                        setOffsetYDraft(value);
                        const n = Number(value);
                        if (value.trim() !== "" && value.trim() !== "-" && Number.isFinite(n)) {
                          update("offsetY", Math.max(-400, Math.min(400, Math.round(n))));
                        }
                      }}
                      onBlur={() => commitOffset("offsetY", offsetYDraft, setOffsetYDraft)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                    />
                  </label>
                </div>
              ) : null}

              <details className="details-card live-advanced">
                <summary>
                  <span>{t("live.config.advanced")}</span>
                  <Icon name="chevron" size={16} />
                </summary>
                <div className="form-grid">
                  <label className="field">
                    <span>{t("live.config.modelsBaseUrl")}</span>
                    <input
                      type="text"
                      value={settings.modelsBaseUrl}
                      onChange={(e) => update("modelsBaseUrl", e.target.value)}
                      placeholder="https://github.com/…"
                      spellCheck={false}
                    />
                    <small>{t("live.config.modelsBaseUrlHint")}</small>
                  </label>
                  <label className="field">
                    <span>{t("live.config.ffmpegBaseUrl")}</span>
                    <input
                      type="text"
                      value={settings.ffmpegBaseUrl}
                      onChange={(e) => update("ffmpegBaseUrl", e.target.value)}
                      placeholder="https://github.com/…"
                      spellCheck={false}
                    />
                    <small>{t("live.config.ffmpegBaseUrlHint")}</small>
                  </label>
                  <label className="field">
                    <span>{t("live.config.ffmpegPath")}</span>
                    <input
                      type="text"
                      value={settings.ffmpegPath}
                      onChange={(e) => update("ffmpegPath", e.target.value)}
                      placeholder="ffmpeg"
                      spellCheck={false}
                    />
                    <small>{t("live.config.ffmpegPathHint")}</small>
                  </label>
                  <div className="field">
                    <span>{t("live.config.startOnLaunch")}</span>
                    <div className="switch-row">
                      <Toggle
                        checked={settings.startOnLaunch}
                        onChange={(v) => update("startOnLaunch", v)}
                        label={t("live.config.startOnLaunch")}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <span>{t("live.config.autoRestart")}</span>
                    <div className="switch-row">
                      <Toggle
                        checked={settings.autoRestart}
                        onChange={(v) => update("autoRestart", v)}
                        label={t("live.config.autoRestart")}
                      />
                    </div>
                  </div>
                </div>
                <div className="live-runtime">
                  <div>
                    <span>{t("live.config.runtimeRoot")}</span>
                    <code>{info?.runtimeRoot || "—"}</code>
                  </div>
                  <div>
                    <span>{t("live.config.scriptVersion")}</span>
                    <code>{info?.scriptVersion || "—"}</code>
                  </div>
                  <div>
                    <span>{t("live.config.logPath")}</span>
                    <code>{status?.logPath || info?.logPath || "—"}</code>
                  </div>
                </div>
                <div className="live-actions">
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => void prepare(false)}
                    disabled={busy !== null || running}
                  >
                    {busy === "prepare" ? <Spinner size={14} /> : <Icon name="download" size={15} />}
                    {t("live.config.prepare")}
                  </button>
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={() => void prepare(true)}
                    disabled={busy !== null || running}
                  >
                    <Icon name="refresh" size={15} />
                    {t("live.config.prepareForce")}
                  </button>
                  {info?.ffmpegDownloadable ? (
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => void downloadFFmpeg(true)}
                      disabled={busy !== null || running}
                    >
                      <Icon name="download" size={15} />
                      {t("live.ffmpeg.redownload")}
                    </button>
                  ) : null}
                </div>
              </details>

              <details className="live-obs-help">
                <summary>{t("live.obs.title")}</summary>
                <ol>
                  <li>{t("live.obs.step1")}</li>
                  <li>{t("live.obs.step2")}</li>
                  <li>{t("live.obs.step3")}</li>
                </ol>
                <p>{t("live.obs.note")}</p>
              </details>
            </>
          ) : (
            <div className="live-loading"><Spinner /></div>
          )}
        </section>

        <section className="card logs-card live-logs">
          <div className="logs-toolbar">
            <div>
              <h3>{t("live.logs.title")}</h3>
              <p className="card-hint">{t("live.logs.hint")}</p>
            </div>
            <div className="logs-actions">
              <button type="button" className="btn small ghost" onClick={() => setStick((v) => !v)}>
                {stick ? t("live.logs.pause") : t("live.logs.resume")}
              </button>
              <button type="button" className="btn small ghost" onClick={() => void act(() => S3SI.openLiveLog())}>
                <Icon name="external" size={15} />
                {t("live.logs.open")}
              </button>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => void act(async () => {
                  await S3SI.clearLiveLogs();
                  setLogs([]);
                }, t("live.logs.cleared"))}
              >
                <Icon name="trash" size={15} />
                {t("live.logs.clear")}
              </button>
            </div>
          </div>
          <div
            className="log-box live-log-box"
            ref={logRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
            }}
          >
            {visibleLogs.length === 0 ? (
              <div className="log-empty">{t("live.logs.empty")}</div>
            ) : (
              visibleLogs.map((entry, i) => (
                <div key={`${entry.at}-${i}`} className={cls("log-line", `stream-${entry.stream}`)}>
                  <span className="log-time">{fmtClock(entry.at)}</span>
                  <span className="log-text">{tb(entry.text)}</span>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
