import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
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
import { cls, errText } from "../utils/format";
import { type AppCommand, useCommands } from "../framework/commands";
import { Icon } from "../components/icons";
import { Spinner, StatCard, StatusDot, Toggle } from "../components/ui";
import { Select } from "../components/select";
import type { Toast } from "../profiles/model";
import {
  baseName,
  fmtBytes,
  fmtLiveDuration,
  GAME_UI_LANG_OPTIONS,
  liveHealthPill,
  liveStateLabel,
  liveTone,
} from "./model";
import { LiveAdvancedPanel, LiveLogsPanel, type AdvancedCheck } from "./LiveAdvancedPanel";
import { LiveLayoutCard } from "./LiveLayoutCard";
import { LanCompanionCard } from "./LanCompanionCard";
import { ReplayPlayerCard } from "./ReplayPlayerCard";
import { RecentMatchesCard } from "./RecentMatchesCard";
import { Combobox } from "../components/combobox";

const MODELS_PROGRESS_LABELS = new Set(["ffmpeg", "ffmpeg-extract", "运行时组件"]);

/**
 * Game-UI language picker. The kill-feed / death-banner grammar is localized,
 * so the choice applies to a capture device and a replay file alike.
 */
function GameLanguageField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="form-grid live-lang-grid">
      <div className="field">
        <span>{t("live.config.uiLang")}</span>
        <Select
          value={value}
          options={GAME_UI_LANG_OPTIONS.map((option) => ({
            value: option.value,
            label: t(option.labelKey),
          }))}
          onChange={onChange}
          ariaLabel={t("live.config.uiLang")}
        />
        <small>{t("live.config.uiLangHint")}</small>
      </div>
    </div>
  );
}

export function LivePage({
  status,
  notify,
  scrollRef,
  onOpenSettings,
}: {
  status: LiveStatus | null;
  notify: (kind: Toast["kind"], message: string, action?: Toast["action"]) => void;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onOpenSettings: () => void;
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
      const saved = await S3SI.saveLiveSettings(next);
      // Go mints the LAN companion token on first enable, so adopt the saved
      // value or the QR would encode a URL the server rejects off-loopback.
      setSettings((current) =>
        current ? { ...current, lanToken: saved.lanToken } : saved
      );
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

  // Switching the input kind while a session runs used to leave the hero on
  // "Stop" and hide the replay card, so clicking a recording appeared to do
  // nothing. Stop first and let the start button reflect the new mode.
  const switchKind = async (next: "live" | "file") => {
    if (!settings || settings.sourceKind === next) return;
    update("sourceKind", next);
    if (status?.running) {
      notify("info", t("live.mode.switchStops"));
      await stop();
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
      if (path) {
        update("file", path);
        notify("success", t("live.file.picked", { name: baseName(path) }));
      }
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

  const copyUrl = async () => {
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
  };

  const state = status?.state ?? "stopped";
  const h = status?.health ?? null;
  const tone = h?.error ? "warn" : liveTone(state);
  const running = status?.running ?? false;
  const port = status?.port ?? settings?.port ?? 8765;
  const url = status?.url || `http://127.0.0.1:${port}/`;
  const clients = status?.clients ?? 0;
  const obsRunning = status?.obsRunning ?? false;
  const obsAttached = clients > 0;
  const obsReadyToAttach = state === "running";
  const obsTone = obsAttached ? "ok" : obsReadyToAttach && obsRunning ? "warn" : "idle";
  const obsLabel = obsAttached
    ? t("live.health.obsConnected", { count: clients })
    : obsReadyToAttach && obsRunning
      ? t("live.health.obsRunning")
      : t("live.health.obsIdle");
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
  const effectiveKind = running && status ? status.sourceKind || kind : kind;
  const sourceValue = running && status?.source
    ? effectiveKind === "file" ? baseName(status.source) : status.source
    : kind === "live"
      ? settings?.source ?? ""
      : settings?.file ? baseName(settings.file) : "";
  const sourceOk = kind === "live"
    ? !!sourceValue.trim() && (info?.supported ?? false)
    : !!sourceValue;
  const visibleLogs = logs.filter((entry) => !entry.text.startsWith("[models] progress "));
  // Veyra's virtual camera switches itself off after playback or a source
  // change; the picture freezes while the pipeline keeps reporting running.
  const veyraSource = /veyra/i.test(sourceValue) ||
    sources.some((source) => /veyra/i.test(source.name));
  // Live capture reads cameras and virtual cameras, so macOS only needs its
  // Camera grant; a denied one would make ffmpeg produce no frames at all.
  const macCameraDenied = info?.platform === "darwin" &&
    (info.cameraPermission === "denied" ||
      info.cameraPermission === "restricted");
  const macCameraNote = info?.platform === "darwin" &&
    info.cameraPermission !== "authorized";

  const envMissing: string[] = [];
  if (!info || !info.denoPath || !!info.denoError) envMissing.push(t("live.guide.envDeno"));
  if (!info?.ffmpegPath) envMissing.push(t("live.guide.envFfmpeg"));
  if (!modelsReady) envMissing.push(t("live.guide.envModels"));
  if (!info?.scriptVersion || !!info?.scriptError) envMissing.push(t("live.guide.envScript"));
  const envReady = envMissing.length === 0;
  const envAction = !info?.ffmpegPath && info?.ffmpegDownloadable
    ? () => downloadFFmpeg(false)
    : !modelsReady
      ? () => prepare(false)
      : null;

  const headline = h?.error
    ? tb(h.error)
    : status?.error
      ? tb(status.error)
      : state === "running"
        ? h?.active
          ? t("live.headline.active", { kills: h.kills, deaths: h.deaths })
          : effectiveKind === "file"
            ? t("live.headline.fileIdle")
            : t("live.headline.liveIdle")
        : state === "preparing"
          ? t("live.headline.preparing")
          : state === "starting"
            ? t("live.headline.starting")
            : state === "reconnecting"
              ? t("live.headline.reconnecting")
              : state === "error"
                ? t("live.headline.error")
                : effectiveKind === "file"
                  ? t("live.headline.fileIdle")
                  : t("live.headline.liveIdle");

  const healthPill = liveHealthPill(h, running, state);
  const healthTone = healthPill.tone;
  const healthLabel = healthPill.label;

  const checks: AdvancedCheck[] = [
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

  // Live log clearing follows the same undo-first contract as profile logs:
  // hide now, commit the file deletion after the toast window, restore on undo.
  const clearTimer = useRef<number | null>(null);
  const clearLogs = () => {
    const snapshot = logs;
    setLogs([]);
    if (clearTimer.current !== null) window.clearTimeout(clearTimer.current);
    clearTimer.current = window.setTimeout(() => {
      clearTimer.current = null;
      void S3SI.clearLiveLogs().catch((err) => {
        setLogs(snapshot);
        notify("error", errText(err));
      });
    }, 6000);
    notify("info", t("live.logs.cleared"), {
      label: t("common.undo"),
      run: () => {
        if (clearTimer.current !== null) {
          window.clearTimeout(clearTimer.current);
          clearTimer.current = null;
        }
        setLogs((list) => [...snapshot, ...list].slice(-600));
      },
    });
  };

  // The palette sees these only while the Live workspace is mounted, so ⌘K
  // always offers the actions that make sense on the current screen.
  const liveCommands = useMemo<AppCommand[]>(() => {
    const group = t("command.groupLive");
    const list: AppCommand[] = [];
    if (running) {
      list.push({
        id: "live.stop",
        label: t("live.stop"),
        group,
        icon: "pause",
        keywords: ["stop", "live", "obs"],
        disabled: busy !== null,
        priority: 10,
        run: () => void stop(),
      });
    } else {
      list.push({
        id: "live.start",
        label: t("live.start"),
        group,
        icon: "play",
        keywords: ["start", "live", "obs", "stream"],
        disabled: busy !== null || !settings || state === "preparing",
        priority: 10,
        run: () => void start(),
      });
    }
    list.push({
      id: "live.copyUrl",
      label: t("live.copyUrl"),
      group,
      icon: "copy",
      keywords: ["url", "copy", "obs", "browser"],
      priority: 10,
      run: () => void copyUrl(),
    });
    list.push({
      id: "live.openPreview",
      label: t("live.openPreview"),
      group,
      icon: "external",
      keywords: ["preview", "open", "browser"],
      disabled: !running,
      priority: 10,
      run: () => void act(() => S3SI.openLiveURL()),
    });
    list.push({
      id: "live.refresh",
      label: t("live.refresh"),
      group,
      icon: "refresh",
      keywords: ["refresh", "preflight", "status"],
      disabled: busy !== null,
      priority: 10,
      run: () => void act(refreshInfo),
    });
    return list;
  }, [running, busy, settings, state, url]);

  useCommands(liveCommands);

  return (
    <div className="live-page" ref={scrollRef}>
      <section className={cls("live-hero", `tone-${tone}`)}>
        <div className="live-hero-text">
          <div className="live-segment live-mode-segment" role="group" aria-label={t("live.config.sourceKind")}>
            <button
              type="button"
              className={cls("segment", kind === "live" && "active")}
              onClick={() => void switchKind("live")}
            >
              {t("live.mode.live")}
            </button>
            <button
              type="button"
              className={cls("segment", kind === "file" && "active")}
              onClick={() => void switchKind("file")}
            >
              {t("live.mode.file")}
            </button>
          </div>
          <span className="eyebrow">
            <StatusDot tone={tone} />
            {liveStateLabel(state)}
          </span>
          <h2>{headline}</h2>
          <p className="live-hero-sub">
            {effectiveKind === "live" ? t("live.mode.live") : t("live.mode.file")}
            <span className="dot-sep">·</span>
            {t("live.sourceLine", { source: sourceValue || "—", port })}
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
            <button type="button" className="btn small ghost" onClick={() => void pickFFmpeg()}>
              <Icon name="folder" size={15} />
              {t("live.ffmpeg.pick")}
            </button>
          </div>
        </section>
      ) : null}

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
      </div>

      <div className="live-health-strip">
        <span
          className={cls("live-health-pill", `tone-${healthTone}`)}
          title={healthPill.detail || undefined}
        >
          <StatusDot tone={healthTone} />
          {healthLabel}
        </span>
        <span className="live-health-sep" aria-hidden="true" />
        <span
          className={cls("live-health-obs", obsAttached && "on", !obsAttached && obsRunning && "warn")}
          title={obsAttached
            ? t("live.health.obsConnected", { count: clients })
            : obsRunning
              ? t("live.obs.detectedHint")
              : t("live.obs.missingHint")}
        >
          <Icon name="broadcast" size={14} />
          {obsLabel}
        </span>
        {state === "running" && status ? (
          <span className="live-health-uptime">
            {t("live.uptime", { time: fmtLiveDuration(status.uptimeSeconds) })}
          </span>
        ) : null}
      </div>

      <RecentMatchesCard notify={notify} onOpenSettings={onOpenSettings} />

      <section className="card form-card live-config">
        <div className="card-head">
          <div>
            <h3>{kind === "live" ? t("live.guide.liveTitle") : t("live.guide.fileTitle")}</h3>
            <p className="card-hint">
              {kind === "live" ? t("live.guide.liveHint") : t("live.guide.fileHint")}
            </p>
          </div>
        </div>

        {!settings ? (
          <div className="live-loading"><Spinner /></div>
        ) : kind === "live" ? (
          <div className="live-guide">
            <div className={cls("live-guide-step", envReady && "done")}>
              <span className="live-guide-index" aria-hidden="true">1</span>
              <div className="live-guide-body">
                <div className="live-guide-head">
                  <strong>{t("live.guide.stepEnv")}</strong>
                  <span className={cls("live-guide-pill", envReady ? "ok" : "warn")}>
                    <StatusDot tone={envReady ? "ok" : "warn"} />
                    {envReady
                      ? t("live.guide.envReady")
                      : t("live.guide.envMissing", {
                        items: envMissing.join(t("live.guide.listSeparator")),
                      })}
                  </span>
                </div>
                {!envReady && envAction ? (
                  <div className="live-guide-actions">
                    <button
                      type="button"
                      className="btn small primary"
                      onClick={envAction}
                      disabled={busy !== null || running}
                    >
                      {busy === "ffmpeg" || busy === "prepare" ? <Spinner size={14} /> : <Icon name="download" size={15} />}
                      {t("live.guide.prepare")}
                    </button>
                  </div>
                ) : null}
              </div>
            </div>

            <div className={cls("live-guide-step", sourceOk && "done")}>
              <span className="live-guide-index" aria-hidden="true">2</span>
              <div className="live-guide-body">
                <strong>{t("live.guide.stepSource")}</strong>
                <div className="live-input-row">
                  <Combobox
                    value={settings.source}
                    options={sources.map((source) => ({ value: source.name, label: source.label || source.name }))}
                    onChange={(next) => update("source", next)}
                    placeholder={t("live.config.sourcePlaceholder")}
                    ariaLabel={t("live.config.source")}
                    searchPlaceholder={t("live.config.searchDevices")}
                    noResultsLabel={t("live.config.noDevices")}
                    customLabel={(name) => t("live.config.useCustom", { name })}
                  />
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
                <small>
                  {info && !info.supported ? t("live.config.unsupported") : t("live.guide.sourceTip")}
                </small>
                <GameLanguageField
                  value={settings.uiLang}
                  onChange={(next) => update("uiLang", next)}
                />
                {veyraSource ? <small className="live-source-note">{t("live.guide.veyraTip")}</small> : null}
                {info?.platform === "darwin" && macCameraNote ? (
                  <small className="live-source-note">
                    {macCameraDenied
                      ? t("live.guide.macCameraDenied")
                      : t("live.guide.macPermission")}
                  </small>
                ) : null}
                {macCameraDenied ? (
                  <small>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => void act(() => S3SI.openCameraSettings())}
                    >
                      {t("live.guide.openCameraSettings")}
                    </button>
                  </small>
                ) : null}
                <small>{t("live.guide.startHint")}</small>
              </div>
            </div>

            <div className="live-guide-step">
              <span className="live-guide-index" aria-hidden="true">3</span>
              <div className="live-guide-body">
                <div className="live-guide-head">
                  <strong>{t("live.guide.stepObs")}</strong>
                  <span className={cls("live-guide-pill", obsTone === "ok" ? "ok" : obsTone === "warn" ? "warn" : "idle")}>
                    <StatusDot tone={obsTone} />
                    {obsLabel}
                  </span>
                </div>
                <code className="live-url">{url}</code>
                <div className="live-url-actions">
                  <button type="button" className="btn small" onClick={() => void copyUrl()}>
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
                <small>{t("live.guide.obsInstruction")}</small>
                {state === "running" && !obsAttached ? (
                  <div className={cls("live-obs-hint", obsRunning ? "warn" : "idle")}>
                    <Icon name="broadcast" size={16} />
                    <div>
                      <strong>
                        {obsRunning
                          ? t("live.obs.detectedTitle")
                          : t("live.obs.missingTitle")}
                      </strong>
                      <p>
                        {obsRunning
                          ? t("live.obs.detectedHint")
                          : t("live.obs.missingHint")}
                      </p>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          <div className="live-file-guide">
            <div className="live-guide-step">
              <span className="live-guide-index" aria-hidden="true">1</span>
              <div className="live-guide-body">
                <strong>{t("live.config.file")}</strong>
                <div className="live-input-row">
                  <input
                    type="text"
                    value={settings.file}
                    onChange={(e) => update("file", e.target.value)}
                    placeholder="C:\\recordings\\battle.mkv"
                    aria-label={t("live.config.file")}
                    spellCheck={false}
                  />
                  <button type="button" className="btn small" onClick={() => void pickFile()}>
                    <Icon name="folder" size={15} />
                    {t("live.config.pickFile")}
                  </button>
                </div>
                <GameLanguageField
                  value={settings.uiLang}
                  onChange={(next) => update("uiLang", next)}
                />
              </div>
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
            <ReplayPlayerCard
              status={status}
              running={running}
              kind={effectiveKind}
              file={settings.file}
              busy={busy}
              state={state}
              onStart={() => void start()}
              onPick={() => void pickFile()}
              notify={notify}
            />
          </div>
        )}
      </section>

      <LiveLayoutCard running={running} url={url} notify={notify} />

      <LanCompanionCard
        settings={settings}
        info={info}
        status={status}
        notify={notify}
        onUpdate={update}
      />

      <LiveAdvancedPanel
        info={info}
        settings={settings}
        status={status}
        checks={checks}
        portDraft={portDraft}
        offsetXDraft={offsetXDraft}
        offsetYDraft={offsetYDraft}
        onPortDraft={setPortDraft}
        onOffsetXDraft={setOffsetXDraft}
        onOffsetYDraft={setOffsetYDraft}
        onCommitPort={commitPort}
        onCommitOffset={commitOffset}
        onUpdate={update}
        busy={busy}
        running={running}
        onPrepare={(force) => void prepare(force)}
        onDownloadFFmpeg={(force) => void downloadFFmpeg(force)}
      />

      <LiveLogsPanel
        logs={visibleLogs}
        stick={stick}
        logRef={logRef}
        onToggleStick={() => setStick((v) => !v)}
        onScroll={setStick}
        onOpen={() => void act(() => S3SI.openLiveLog())}
        onClear={clearLogs}
      />
    </div>
  );
}
