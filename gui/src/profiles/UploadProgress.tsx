import type { UploadProgress } from "../mygo";
import { t, type TKey } from "../i18n";
import { cls } from "../utils/format";

const PHASE_KEYS: Record<string, TKey> = {
  auth: "upload.phase.auth",
  fetching: "upload.phase.fetching",
  checking: "upload.phase.checking",
  exporting_file: "upload.phase.exporting_file",
  uploading_stat_ink: "upload.phase.uploading_stat_ink",
  uploading_coop: "upload.phase.uploading_coop",
};

const SHORT_KEYS: Record<string, TKey> = {
  auth: "upload.short.auth",
  fetching: "upload.short.fetching",
  checking: "upload.short.checking",
  exporting_file: "upload.short.exporting_file",
  uploading_stat_ink: "upload.short.uploading_stat_ink",
  uploading_coop: "upload.short.uploading_coop",
};

const TARGET_KEYS: Record<string, TKey> = {
  nintendo: "upload.target.nintendo",
  splatnet: "upload.target.splatnet",
  "stat.ink": "upload.target.stat_ink",
  file: "upload.target.file",
};

const DETAIL_KEYS: Record<string, TKey> = {
  auth: "upload.detail.auth",
  fetching: "upload.detail.fetching",
  checking: "upload.detail.checking",
  exporting_file: "upload.detail.exporting_file",
  uploading_stat_ink: "upload.detail.uploading_stat_ink",
  uploading_coop: "upload.detail.uploading_coop",
};

export function uploadPhaseLabel(progress: UploadProgress): string {
  const key = PHASE_KEYS[progress.phase] ?? "upload.phase.fetching";
  return t(key);
}

export function uploadTargetLabel(progress: UploadProgress): string {
  const key = TARGET_KEYS[progress.target];
  return key ? t(key) : "";
}

/** Status-card headline: phase plus live counters when the phase can count. */
export function uploadHeadline(progress: UploadProgress): string {
  const phase = uploadPhaseLabel(progress);
  if (progress.total > 0) {
    return `${phase} · ${
      t("upload.count", {
        current: progress.current,
        total: progress.total,
        percent: progress.percent,
      })
    }`;
  }
  return `${phase}…`;
}

/** Sidebar stays short: prefer counters, fall back to a compact phase name. */
export function uploadShortLabel(progress: UploadProgress): string {
  if (progress.total > 0) {
    return `${progress.current}/${progress.total}`;
  }
  const key = SHORT_KEYS[progress.phase] ?? "upload.short.fetching";
  return t(key);
}

function compactDetail(progress: UploadProgress): string {
  const message = progress.message.trim();
  if (message) {
    if (/^https?:\/\//i.test(message)) {
      try {
        const url = new URL(message);
        return `${url.host}${url.pathname}`;
      } catch {
        return message;
      }
    }
    return message;
  }
  const key = DETAIL_KEYS[progress.phase];
  return key ? t(key) : t("upload.detail.generic");
}

export function UploadProgressStrip({
  progress,
  onDiagnostics,
}: {
  progress: UploadProgress;
  onDiagnostics: () => void;
}) {
  const determinate = progress.total > 0;
  const percent = Math.max(0, Math.min(100, progress.percent));
  const detail = compactDetail(progress);

  return (
    <div className={cls("upload-progress", !determinate && "is-indeterminate")}>
      <div
        className={cls(
          "upload-progress-track",
          determinate ? "is-determinate" : "is-indeterminate",
        )}
        role="progressbar"
        aria-label={uploadPhaseLabel(progress)}
        aria-valuemin={0}
        aria-valuemax={determinate ? 100 : undefined}
        aria-valuenow={determinate ? percent : undefined}
      >
        <span
          className="upload-progress-fill"
          style={determinate ? { width: `${percent}%` } : undefined}
        />
      </div>
      <div className="upload-progress-meta">
        <span className="upload-progress-detail" title={detail}>
          {detail}
        </span>
        <button type="button" className="text-btn upload-progress-link" onClick={onDiagnostics}>
          {t("diagnostics.open")}
        </button>
      </div>
    </div>
  );
}
