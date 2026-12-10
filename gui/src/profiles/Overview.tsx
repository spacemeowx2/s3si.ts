import { useState } from "react";
import type { BattleRecord, ProfileView, UploadProgress } from "../mygo";
import { t, tb, tp } from "../i18n";
import {
  cls,
  fmtDateTime,
  fmtDuration,
  fmtRelative,
  maskKey,
  parseTime,
} from "../utils/format";
import { Icon } from "../components/icons";
import { StatusDot } from "../components/ui";
import { EXPORTERS, profileStatus, type Toast } from "./model";
import { BattleRow } from "./BattleRow";
import { QuickSetupCard } from "./QuickSetupCard";
import { uploadHeadline, uploadTargetLabel, UploadProgressStrip } from "./UploadProgress";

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

/**
 * The profile home surface. It answers three questions in order: is it healthy
 * right now, when will it run next, and what did it do last. Technical evidence
 * stays behind the diagnostics dialog instead of competing with the answer.
 */
export function Overview({
  profile,
  progress,
  now,
  battles,
  battlesLoading,
  localExport,
  onLogin,
  onSplatnet,
  onRun,
  onToggle,
  onOpenFolder,
  onBattles,
  onOpenBattle,
  onDiagnostics,
  notify,
}: {
  profile: ProfileView;
  progress: UploadProgress | null;
  now: number;
  battles: BattleRecord[];
  battlesLoading: boolean;
  localExport: boolean;
  onLogin: () => void;
  onSplatnet: () => void;
  onRun: () => void;
  onToggle: () => void;
  onOpenFolder: () => void;
  onBattles: () => void;
  onOpenBattle: (record: BattleRecord) => void;
  onDiagnostics: () => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const status = profileStatus(profile);
  const upload = profile.running && progress?.active ? progress : null;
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

  const needsSetup = (!profile.hasGToken || !!profile.setupError) &&
    !dismissedIds.includes(profile.id);

  return (
    <div className="overview">
      {needsSetup ? null : (
        <section className={cls("console", `tone-${status.tone}`)}>
          <div className="console-head">
            <div className="console-copy">
              <span className="eyebrow">
                <StatusDot tone={status.tone} />
                {status.label}
                {upload && uploadTargetLabel(upload) ? (
                  <span className="upload-target">{uploadTargetLabel(upload)}</span>
                ) : null}
              </span>
              <h3>{upload ? uploadHeadline(upload) : status.detail}</h3>
            </div>
            <div className="console-actions">
              <button type="button" className="btn ghost" onClick={onToggle}>
                <Icon name={profile.enabled ? "pause" : "play"} size={15} />
                {profile.enabled ? t("overview.pauseAuto") : t("overview.resumeAuto")}
              </button>
            </div>
          </div>

          {upload ? (
            <UploadProgressStrip progress={upload} onDiagnostics={onDiagnostics} />
          ) : null}

          <dl className="console-metrics">
            <div className="console-metric">
              <dt>{t("overview.stat.lastSuccess")}</dt>
              <dd>{profile.lastSuccessAt ? fmtRelative(profile.lastSuccessAt, now) : "—"}</dd>
              <span>{profile.lastSuccessAt ? fmtDateTime(profile.lastSuccessAt) : t("overview.stat.lastSuccessNone")}</span>
            </div>
            <div className="console-metric">
              <dt>{t("overview.stat.nextRun")}</dt>
              <dd>{nextText}</dd>
              <span>
                {profile.setupError
                  ? tb(profile.setupError)
                  : profile.enabled
                    ? t("overview.stat.nextScheduler")
                    : t("overview.stat.nextResume")}
              </span>
            </div>
            <div className="console-metric">
              <dt>{t("overview.stat.lastUploaded")}</dt>
              <dd>{profile.lastUploaded > 0 ? tp("overview.uploadedCount", profile.lastUploaded) : "—"}</dd>
              <span>{profile.lastUploaded > 0 ? t("overview.stat.lastUploadedHint") : t("overview.stat.lastUploadedNone")}</span>
            </div>
            <div className="console-metric">
              <dt>{t("overview.stat.interval")}</dt>
              <dd>
                {profile.intervalMinutes} {t("settings.minutesUnit")}
              </dd>
              <span>{profile.enabled ? t("overview.stat.intervalAuto") : t("overview.stat.intervalManual")}</span>
            </div>
          </dl>
        </section>
      )}

      {needsSetup ? (
        <QuickSetupCard
          profile={profile}
          notify={notify}
          onLogin={onLogin}
          onRun={onRun}
          onSkip={() => dismissQuickSetup(profile.id)}
        />
      ) : null}

      {profile.lastError ? (
        <section className="card error-card">
          <div className="error-card-head">
            <Icon name="alert" size={18} />
            <strong>{t("overview.lastErrorTitle")}</strong>
          </div>
          <p>{tb(profile.lastError)}</p>
          <div className="error-card-actions">
            <button type="button" className="btn small ghost" onClick={onDiagnostics}>
              <Icon name="terminal" size={15} />
              {t("diagnostics.open")}
            </button>
          </div>
        </section>
      ) : null}

      <div className="overview-grid">
        <section className="card info-card">
          <div className="card-head">
            <h3>{t("overview.accountExport")}</h3>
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
            <h3>{t("battles.recentTitle")}</h3>
            <button type="button" className="text-btn" onClick={onBattles}>
              {t("battles.viewAll")}
            </button>
          </div>
          {battlesLoading ? (
            <div className="history-skeleton" aria-hidden="true">
              {[0, 1, 2].map((row) => (
                <div key={row} className="history-skeleton-row">
                  <span className="skeleton skeleton-pill" />
                  <span className="skeleton skeleton-line" />
                </div>
              ))}
            </div>
          ) : battles.length === 0 ? (
            <div className="recent-empty">
              <Icon name="terminal" size={22} />
              <p>{localExport ? t("battles.emptyTitle") : t("battles.exportOffTitle")}</p>
              <button type="button" className="text-btn" onClick={onBattles}>
                {localExport ? t("battles.viewAll") : t("battles.exportEnable")}
              </button>
            </div>
          ) : (
            <div className="battle-list">
              {battles.map((record, index) => (
                <BattleRow
                  key={`${record.id}-${index}`}
                  record={record}
                  compact
                  onOpen={() => onOpenBattle(record)}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
