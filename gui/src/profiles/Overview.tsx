import { useState } from "react";
import type { LogEntry, ProfileView } from "../mygo";
import { t, tb, tp } from "../i18n";
import {
  cls,
  fmtClock,
  fmtDateTime,
  fmtDuration,
  fmtRelative,
  maskKey,
  parseTime,
} from "../utils/format";
import { Icon } from "../components/icons";
import { Spinner, StatCard, StatusDot } from "../components/ui";
import { EXPORTERS, profileStatus, type Toast } from "./model";
import { QuickSetupCard } from "./QuickSetupCard";

const QUICK_SETUP_DISMISSED_KEY = "s3si.quickSetupDismissed";

function readDismissedQuickSetup(): string[] {
  try {
    const raw = window.localStorage.getItem(QUICK_SETUP_DISMISSED_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function Overview({
  profile,
  now,
  logs,
  onLogin,
  onSplatnet,
  onRun,
  onToggle,
  onCancel,
  onOpenFolder,
  onLogs,
  notify,
}: {
  profile: ProfileView;
  now: number;
  logs: LogEntry[];
  onLogin: () => void;
  onSplatnet: () => void;
  onRun: () => void;
  onToggle: () => void;
  onCancel: () => void;
  onOpenFolder: () => void;
  onLogs: () => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const status = profileStatus(profile);
  const next = parseTime(profile.nextRunAt);
  const nextText = !profile.enabled
    ? t("overview.nextStatusPaused")
    : profile.setupError
      ? t("overview.nextStatusSetup")
      : next === null
        ? t("overview.nextStatusWait")
        : fmtDuration((next - now) / 1000);

  const [dismissedIds, setDismissedIds] = useState<string[]>(readDismissedQuickSetup);
  const dismissQuickSetup = (id: string) => {
    setDismissedIds((prev) => {
      if (prev.includes(id)) return prev;
      const next = [...prev, id];
      try {
        window.localStorage.setItem(QUICK_SETUP_DISMISSED_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors in restricted webviews.
      }
      return next;
    });
  };

  const recent = logs.slice(-7);
  const needsSetup = (!profile.hasGToken || !!profile.setupError) &&
    !dismissedIds.includes(profile.id);

  return (
    <div className="overview">
      <section className={cls("status-hero", `tone-${status.tone}`)}>
        <div className="status-hero-text">
          <span className="eyebrow">
            <StatusDot tone={status.tone} />
            {status.label}
          </span>
          <h3>{status.detail}</h3>
          <div className="hero-actions">
            {profile.running ? (
              <button type="button" className="btn small danger" onClick={onCancel}>
                <Icon name="x" size={15} />
                {t("profile.cancelUpload")}
              </button>
            ) : (
              <button
                type="button"
                className="btn small primary"
                onClick={onRun}
                disabled={!!profile.setupError}
                title={profile.setupError ? tb(profile.setupError) : undefined}
              >
                <Icon name="upload" size={15} />
                {t("overview.uploadNow")}
              </button>
            )}
            <button type="button" className="btn small ghost" onClick={onToggle}>
              <Icon name={profile.enabled ? "pause" : "play"} size={15} />
              {profile.enabled ? t("overview.pauseAuto") : t("overview.resumeAuto")}
            </button>
          </div>
        </div>
        <div className="status-orbit" aria-hidden="true">
          <span className="orbit-ring" />
          <span className="orbit-blob" />
          {profile.running ? <span className="orbit-pulse" /> : null}
        </div>
      </section>

      {needsSetup ? (
        <QuickSetupCard
          profile={profile}
          notify={notify}
          onLogin={onLogin}
          onRun={onRun}
          onSkip={() => dismissQuickSetup(profile.id)}
        />
      ) : null}

      <div className="stat-grid">
        <StatCard
          label={t("overview.stat.lastSuccess")}
          value={profile.lastSuccessAt ? fmtRelative(profile.lastSuccessAt, now) : "—"}
          hint={profile.lastSuccessAt
            ? fmtDateTime(profile.lastSuccessAt)
            : t("overview.stat.lastSuccessNone")}
          tone={profile.lastSuccessAt ? "ok" : "idle"}
        />
        <StatCard
          label={t("overview.stat.nextRun")}
          value={nextText}
          hint={profile.setupError
            ? tb(profile.setupError)
            : profile.enabled && next !== null
              ? fmtDateTime(profile.nextRunAt)
              : profile.enabled
                ? t("overview.stat.nextScheduler")
                : t("overview.stat.nextResume")}
          tone={profile.setupError ? "idle" : profile.enabled ? "info" : "idle"}
        />
        <StatCard
          label={t("overview.stat.lastUploaded")}
          value={profile.lastUploaded > 0 ? tp("overview.uploadedCount", profile.lastUploaded) : "—"}
          hint={profile.lastUploaded > 0
            ? t("overview.stat.lastUploadedHint")
            : t("overview.stat.lastUploadedNone")}
          tone="info"
        />
        <StatCard
          label={t("overview.stat.interval")}
          value={`${profile.intervalMinutes} ${t("settings.minutesUnit")}`}
          hint={profile.enabled ? t("overview.stat.intervalAuto") : t("overview.stat.intervalManual")}
          tone={profile.enabled ? "ok" : "idle"}
        />
      </div>

      {profile.lastError ? (
        <section className="card error-card">
          <div className="error-card-head">
            <Icon name="alert" size={18} />
            <strong>{t("overview.lastErrorTitle")}</strong>
          </div>
          <p>{tb(profile.lastError)}</p>
          <button type="button" className="btn small ghost" onClick={onLogs}>
            <Icon name="terminal" size={15} />
            {t("overview.viewLogs")}
          </button>
        </section>
      ) : null}

      <div className="overview-grid">
        <section className="card info-card">
          <div className="card-head">
            <h3>{t("overview.accountExport")}</h3>
            <button
              type="button"
              className="text-btn"
              onClick={onLogin}
              disabled={profile.running}
            >
              {profile.hasGToken ? t("profile.relogin") : t("overview.goLogin")}
            </button>
          </div>

          <div className="info-row">
            <span className="info-label">{t("overview.nintendoLogin")}</span>
            <span className="chip-list">
              <span className={cls("chip", profile.hasSessionToken && "chip-ok")}>
                {profile.hasSessionToken ? t("overview.sessionSaved") : t("overview.notLoggedIn")}
              </span>
              <span className={cls("chip", profile.hasGToken && "chip-ok")}>
                {profile.hasGToken ? t("overview.splatnetOnline") : t("overview.missingSplatnetToken")}
              </span>
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">{t("overview.exportTargets")}</span>
            <span className="chip-list">
              {profile.exporters.length === 0 ? (
                <span className="chip">{t("overview.notFilled")}</span>
              ) : (
                profile.exporters.map((e) => (
                  <span key={e} className="chip chip-accent">
                    {EXPORTERS[e] ? t(EXPORTERS[e].labelKey) : e}
                  </span>
                ))
              )}
            </span>
          </div>

          <div className="info-row">
            <span className="info-label">{t("overview.statInkKey")}</span>
            <span className="info-value">
              {profile.statInkApiKey
                ? maskKey(profile.statInkApiKey)
                : profile.tokenFile
                  ? t("overview.externalTokenFile")
                  : t("overview.notFilled")}
            </span>
          </div>

          <details className="overview-tech-details">
            <summary>
              <span>{t("overview.techDetails")}</span>
              <Icon name="chevron" size={14} />
            </summary>
            <div className="info-row">
              <span className="info-label">{t("overview.nxapiConsentLabel")}</span>
              <span className="info-value">
                <span className={cls("chip", profile.nxapiConsent && "chip-muted")}>
                  {profile.nxapiConsent ? t("overview.nxapiConsent") : t("overview.notFilled")}
                </span>
              </span>
            </div>
            <div className="info-row">
              <span className="info-label">{t("overview.dataDir")}</span>
              <span className="info-value path-value">
                {profile.profilePath}
                <button type="button" className="mini-btn" onClick={onOpenFolder}>
                  <Icon name="folder" size={13} />
                  {t("overview.open")}
                </button>
              </span>
            </div>
          </details>

          <div className="info-actions">
            <button type="button" className="btn small" onClick={onSplatnet} disabled={!profile.hasGToken}>
              <Icon name="external" size={15} />
              {t("overview.openSplatnet")}
            </button>
          </div>
        </section>

        <section className="card recent-card">
          <div className="card-head">
            <h3>{t("overview.recentRuns")}</h3>
            <button type="button" className="text-btn" onClick={onLogs}>
              {t("overview.allLogs")}
            </button>
          </div>
          {recent.length === 0 ? (
            <div className="recent-empty">
              <Icon name="terminal" size={22} />
              <p>{t("overview.noRuns")}</p>
            </div>
          ) : (
            <div className="mini-log">
              {recent.map((entry, i) => (
                <div key={`${entry.at}-${i}`} className={cls("mini-log-line", `stream-${entry.stream}`)}>
                  <span>{fmtClock(entry.at)}</span>
                  <p>{tb(entry.text)}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
