import type { RefObject } from "react";
import type { LiveInfo, LiveSettings, LiveStatus, LogEntry } from "../mygo";
import { t, tb } from "../i18n";
import { cls, fmtClock } from "../utils/format";
import { Icon } from "../components/icons";
import { Spinner, StatusDot, Toggle } from "../components/ui";
import { Select } from "../components/select";

export interface AdvancedCheck {
  key: string;
  ok: boolean;
  label: string;
  value: string;
}

/**
 * Power-user diagnostics and technical controls. Everything here is collapsed
 * by default so the beginner guide stays readable; one click opens latency,
 * queue, preflight, ports, paths, and dependency actions.
 */
export function LiveAdvancedPanel({
  info,
  settings,
  status,
  checks,
  portDraft,
  offsetXDraft,
  offsetYDraft,
  onPortDraft,
  onOffsetXDraft,
  onOffsetYDraft,
  onCommitPort,
  onCommitOffset,
  onUpdate,
  busy,
  running,
  onPrepare,
  onDownloadFFmpeg,
}: {
  info: LiveInfo | null;
  settings: LiveSettings | null;
  status: LiveStatus | null;
  checks: AdvancedCheck[];
  portDraft: string;
  offsetXDraft: string;
  offsetYDraft: string;
  onPortDraft: (value: string) => void;
  onOffsetXDraft: (value: string) => void;
  onOffsetYDraft: (value: string) => void;
  onCommitPort: () => void;
  onCommitOffset: (
    key: "offsetX" | "offsetY",
    draft: string,
    setDraft: (value: string) => void,
  ) => void;
  onUpdate: <K extends keyof LiveSettings>(key: K, value: LiveSettings[K]) => void;
  busy: string | null;
  running: boolean;
  onPrepare: (force: boolean) => void;
  onDownloadFFmpeg: (force: boolean) => void;
}) {
  const h = status?.health ?? null;
  const metrics = [
    { key: "lag", label: t("live.advanced.metricLag"), value: h ? `${Math.round(h.lagMs)} ms` : "—" },
    {
      key: "process",
      label: t("live.advanced.metricProcess"),
      value: h ? `${Math.round(h.processMs)} ms` : "—",
    },
    {
      key: "rate",
      label: t("live.advanced.metricRate"),
      value: h
        ? `${h.fpsActual.toFixed(1)} / ${h.targetFps || h.fps} fps`
        : "—",
    },
    {
      key: "queue",
      label: t("live.advanced.queue"),
      value: h ? `${h.queueDepth} · ${Math.round(h.queueMs)} ms` : "—",
    },
    {
      key: "dropped",
      label: t("live.stat.dropped"),
      value: h ? String(h.droppedFrames) : "—",
    },
    {
      key: "capture-drops",
      label: t("live.advanced.captureDrops"),
      value: h
        ? `${h.captureDroppedFrames} · ${h.captureDropsRecent}/5s`
        : "—",
    },
    { key: "clients", label: t("live.stat.clients"), value: String(status?.clients ?? 0) },
    {
      key: "models",
      label: t("live.advanced.models"),
      value: h ? `${h.context || "—"} · ${h.hmm || "—"}` : "—",
    },
  ];

  return (
    <details className="card details-card live-advanced">
      <summary>
        <span>{t("live.advanced.title")}</span>
        <Icon name="chevron" size={16} />
      </summary>
      <p className="live-advanced-hint">{t("live.advanced.hint")}</p>

      <div className="live-metrics">
        {metrics.map((metric) => (
          <div key={metric.key} className="live-metric">
            <span>{metric.label}</span>
            <strong title={metric.value}>{metric.value}</strong>
          </div>
        ))}
      </div>

      <section className="live-advanced-section">
        <h4>{t("live.advanced.preflight")}</h4>
        <div className="live-checks">
          {checks.map((check) => (
            <div key={check.key} className={cls("live-check", check.ok ? "ok" : "warn")}>
              <StatusDot tone={check.ok ? "ok" : "warn"} />
              <div>
                <span>{check.label}</span>
                <strong title={check.value}>{check.value}</strong>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="live-advanced-section">
        <h4>{t("live.advanced.settings")}</h4>
        {settings ? (
          <>
            <div className="form-grid">
              <label className="field">
                <span>{t("live.config.port")}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={portDraft}
                  onChange={(e) => {
                    const value = e.target.value;
                    onPortDraft(value);
                    const port = Number(value);
                    if (Number.isFinite(port) && port >= 1024 && port <= 65535) {
                      onUpdate("port", Math.round(port));
                    }
                  }}
                  onBlur={onCommitPort}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                />
              </label>
              <div className="field">
                <span>{t("live.config.fps")}</span>
                <Select
                  value={String(settings.fps)}
                  options={[5, 10, 15, 20].map((fps) => ({ value: String(fps), label: `${fps} fps` }))}
                  onChange={(next) => onUpdate("fps", Number(next) || 10)}
                  ariaLabel={t("live.config.fps")}
                />
              </div>
            </div>

            <div className="live-toggle-grid">
              <div className="field">
                <span>{t("live.config.autoLayout")}</span>
                <div className="switch-row">
                  <Toggle
                    checked={settings.autoLayout}
                    onChange={(v) => onUpdate("autoLayout", v)}
                    label={t("live.config.autoLayout")}
                  />
                  <small>{t("live.config.autoLayoutHint")}</small>
                </div>
              </div>
              <div className="field">
                <span>{t("live.config.team")}</span>
                <div className="switch-row">
                  <Toggle
                    checked={settings.team}
                    onChange={(v) => onUpdate("team", v)}
                    label={t("live.config.team")}
                  />
                  <small>{t("live.config.teamHint")}</small>
                </div>
              </div>
              <div className="field">
                <span>{t("live.config.llm")}</span>
                <div className="switch-row">
                  <Toggle
                    checked={settings.llm}
                    onChange={(v) => onUpdate("llm", v)}
                    label={t("live.config.llm")}
                  />
                  <small>{t("live.config.llmHint")}</small>
                </div>
              </div>
            </div>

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
                      onOffsetXDraft(value);
                      const n = Number(value);
                      if (value.trim() !== "" && value.trim() !== "-" && Number.isFinite(n)) {
                        onUpdate("offsetX", Math.max(-400, Math.min(400, Math.round(n))));
                      }
                    }}
                    onBlur={() => onCommitOffset("offsetX", offsetXDraft, onOffsetXDraft)}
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
                      onOffsetYDraft(value);
                      const n = Number(value);
                      if (value.trim() !== "" && value.trim() !== "-" && Number.isFinite(n)) {
                        onUpdate("offsetY", Math.max(-400, Math.min(400, Math.round(n))));
                      }
                    }}
                    onBlur={() => onCommitOffset("offsetY", offsetYDraft, onOffsetYDraft)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                    }}
                  />
                </label>
              </div>
            ) : null}

            {settings.llm ? (
              <div className="form-grid">
                <label className="field">
                  <span>{t("live.config.llmUrl")}</span>
                  <input
                    type="text"
                    value={settings.llmUrl}
                    onChange={(e) => onUpdate("llmUrl", e.target.value)}
                    spellCheck={false}
                  />
                </label>
                <label className="field">
                  <span>{t("live.config.llmModel")}</span>
                  <input
                    type="text"
                    value={settings.llmModel}
                    onChange={(e) => onUpdate("llmModel", e.target.value)}
                    spellCheck={false}
                  />
                </label>
              </div>
            ) : null}

            <div className="form-grid">
              <label className="field">
                <span>{t("live.config.modelsBaseUrl")}</span>
                <input
                  type="text"
                  value={settings.modelsBaseUrl}
                  onChange={(e) => onUpdate("modelsBaseUrl", e.target.value)}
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
                  onChange={(e) => onUpdate("ffmpegBaseUrl", e.target.value)}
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
                  onChange={(e) => onUpdate("ffmpegPath", e.target.value)}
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
                    onChange={(v) => onUpdate("startOnLaunch", v)}
                    label={t("live.config.startOnLaunch")}
                  />
                </div>
              </div>
              <div className="field">
                <span>{t("live.config.autoRestart")}</span>
                <div className="switch-row">
                  <Toggle
                    checked={settings.autoRestart}
                    onChange={(v) => onUpdate("autoRestart", v)}
                    label={t("live.config.autoRestart")}
                  />
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="live-loading"><Spinner /></div>
        )}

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
            onClick={() => onPrepare(false)}
            disabled={busy !== null || running}
          >
            {busy === "prepare" ? <Spinner size={14} /> : <Icon name="download" size={15} />}
            {t("live.config.prepare")}
          </button>
          <button
            type="button"
            className="btn small ghost"
            onClick={() => onPrepare(true)}
            disabled={busy !== null || running}
          >
            <Icon name="refresh" size={15} />
            {t("live.config.prepareForce")}
          </button>
          {info?.ffmpegDownloadable ? (
            <button
              type="button"
              className="btn small ghost"
              onClick={() => onDownloadFFmpeg(true)}
              disabled={busy !== null || running}
            >
              <Icon name="download" size={15} />
              {t("live.ffmpeg.redownload")}
            </button>
          ) : null}
        </div>
      </section>
    </details>
  );
}

/** Collapsible live log: collapsed by default, with pause/open/clear actions. */
export function LiveLogsPanel({
  logs,
  stick,
  logRef,
  onToggleStick,
  onScroll,
  onOpen,
  onClear,
}: {
  logs: LogEntry[];
  stick: boolean;
  logRef: RefObject<HTMLDivElement | null>;
  onToggleStick: () => void;
  onScroll: (stick: boolean) => void;
  onOpen: () => void;
  onClear: () => void;
}) {
  return (
    <details className="card details-card live-logs-details">
      <summary>
        <span>{t("live.logs.details", { count: logs.length })}</span>
        <Icon name="chevron" size={16} />
      </summary>
      <div className="live-logs-body">
        <div className="logs-toolbar">
          <div>
            <h4>{t("live.logs.title")}</h4>
            <p className="card-hint">{t("live.logs.hint")}</p>
          </div>
          <div className="logs-actions">
            <button type="button" className="btn small ghost" onClick={onToggleStick}>
              {stick ? t("live.logs.pause") : t("live.logs.resume")}
            </button>
            <button type="button" className="btn small ghost" onClick={onOpen}>
              <Icon name="external" size={15} />
              {t("live.logs.open")}
            </button>
            <button type="button" className="btn small ghost" onClick={onClear}>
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
            onScroll(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
          }}
        >
          {logs.length === 0 ? (
            <div className="log-empty">{t("live.logs.empty")}</div>
          ) : (
            logs.map((entry, i) => (
              <div key={`${entry.at}-${i}`} className={cls("log-line", `stream-${entry.stream}`)}>
                <span className="log-time">{fmtClock(entry.at)}</span>
                <span className="log-text">{tb(entry.text)}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </details>
  );
}
