import { useMemo, useRef, useState } from "react";
import {
  S3SI,
  type AppInfo,
  type LogEntry,
  type ProfileView,
  type RuntimeView,
} from "../mygo";
import { t, tb } from "../i18n";
import { useStickToBottom } from "../framework/hooks";
import { cls, errText, fmtClock, fmtDateTime, fmtRelative } from "../utils/format";
import { Icon } from "../components/icons";
import { Modal, Spinner, StatusDot } from "../components/ui";
import { profileStatus, type Toast } from "./model";

const ISSUE_RE =
  /(失败|错误|无法|异常|超时|error|failed|failure|denied|timeout|panic|exception|unauthorized|not found)/i;
const WARN_RE = /(警告|重试|warning|retry|rate.?limit|429|502|503)/i;

function severityOf(entry: LogEntry): "error" | "warn" | "info" {
  if (ISSUE_RE.test(entry.text)) return "error";
  if (WARN_RE.test(entry.text)) return "warn";
  return "info";
}

/**
 * Advanced surface for the raw uploader output. Normal users never meet this
 * unless something breaks: the dashboard leads with outcomes and plain-language
 * fixes, and the technical evidence lives one deliberate click away.
 */
export function DiagnosticsDialog({
  profile,
  logs,
  now,
  appInfo,
  runtime,
  onClose,
  onClear,
  notify,
}: {
  profile: ProfileView;
  logs: LogEntry[];
  now: number;
  appInfo: AppInfo | null;
  runtime: RuntimeView | null;
  onClose: () => void;
  onClear: () => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [copying, setCopying] = useState(false);
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  const decorated = useMemo(
    () => logs.map((entry) => ({ entry, severity: severityOf(entry) })),
    [logs],
  );
  const issueCount = decorated.filter((row) => row.severity !== "info").length;
  const rows = issuesOnly ? decorated.filter((row) => row.severity !== "info") : decorated;
  useStickToBottom(logBoxRef, true, rows);

  const status = profileStatus(profile);

  const copyDiagnostics = async () => {
    const lines = rows.slice(-120).map(
      (row) => `${fmtClock(row.entry.at)} [${row.entry.stream}] ${row.entry.text}`,
    );
    const text = [
      "s3si diagnostics",
      `s3si: ${appInfo?.version ?? "—"} · shell: ${runtime?.shellVersion ?? "—"} · deno: ${
        runtime?.denoVersion ?? "—"
      }`,
      `platform: ${appInfo?.platform ?? "—"}`,
      `profile: ${profile.name} (${profile.id})`,
      `state: ${status.label}`,
      `lastSuccess: ${profile.lastSuccessAt || "—"}`,
      `lastError: ${profile.lastError || "—"}`,
      "",
      ...lines,
    ].join("\n");
    setCopying(true);
    try {
      await S3SI.copyText(text);
      notify("success", t("diagnostics.copied"));
    } catch (err) {
      try {
        await navigator.clipboard.writeText(text);
        notify("success", t("diagnostics.copied"));
      } catch {
        notify("error", t("diagnostics.copyFailed", { error: errText(err) }));
      }
    } finally {
      setCopying(false);
    }
  };

  return (
    <Modal
      title={t("diagnostics.title")}
      subtitle={t("diagnostics.subtitle")}
      onClose={onClose}
      wide
    >
      <div className="diagnostics">
        <dl className="diagnostics-meta">
          <div>
            <dt>{t("diagnostics.account")}</dt>
            <dd>{profile.name}</dd>
          </div>
          <div>
            <dt>{t("diagnostics.state")}</dt>
            <dd>
              <StatusDot tone={status.tone} />
              {status.label}
            </dd>
          </div>
          <div>
            <dt>{t("diagnostics.lastSuccess")}</dt>
            <dd>{profile.lastSuccessAt ? fmtRelative(profile.lastSuccessAt, now) : t("diagnostics.none")}</dd>
            {profile.lastSuccessAt ? <small>{fmtDateTime(profile.lastSuccessAt)}</small> : null}
          </div>
          <div>
            <dt>{t("diagnostics.lastIssue")}</dt>
            <dd className={cls(!profile.lastError && "muted")}>
              {profile.lastError ? tb(profile.lastError) : t("diagnostics.none")}
            </dd>
          </div>
        </dl>

        <div className="diagnostics-toolbar">
          <div className="diagnostics-filters" role="group" aria-label={t("diagnostics.filter")}>
            <button
              type="button"
              className={cls("chip-filter", !issuesOnly && "active")}
              onClick={() => setIssuesOnly(false)}
            >
              {t("diagnostics.all")}
              <span>{decorated.length}</span>
            </button>
            <button
              type="button"
              className={cls("chip-filter", issuesOnly && "active")}
              onClick={() => setIssuesOnly(true)}
            >
              {t("diagnostics.issuesOnly")}
              <span>{issueCount}</span>
            </button>
          </div>
          <div className="diagnostics-actions">
            <button
              type="button"
              className="btn small ghost"
              onClick={() => void S3SI.openLogFile(profile.id).catch((err) => notify("error", errText(err)))}
            >
              <Icon name="external" size={15} />
              {t("logs.openFile")}
            </button>
            <button type="button" className="btn small ghost" onClick={onClear}>
              <Icon name="trash" size={15} />
              {t("logs.clear")}
            </button>
          </div>
        </div>

        <div className="diag-box" ref={logBoxRef}>
          {rows.length === 0 ? (
            <div className="log-empty">
              {issuesOnly ? t("diagnostics.emptyIssues") : t("diagnostics.empty")}
            </div>
          ) : (
            rows.map((row, index) => (
              <div
                key={`${row.entry.at}-${index}`}
                className={cls("diag-line", `diag-${row.severity}`)}
              >
                <span className="diag-time">{fmtClock(row.entry.at)}</span>
                <span className="diag-text">{tb(row.entry.text)}</span>
              </div>
            ))
          )}
        </div>

        <div className="diagnostics-foot">
          <p className="diagnostics-hint">{t("diagnostics.hint")}</p>
          <button type="button" className="text-btn" onClick={() => void copyDiagnostics()} disabled={copying}>
            {copying ? <Spinner size={12} /> : null}
            {t("diagnostics.copy")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
