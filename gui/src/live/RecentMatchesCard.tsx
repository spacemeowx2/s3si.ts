import { useCallback, useRef, useState } from "react";
import {
  S3SI,
  events,
  type MatchFeedbackInput,
  type MatchFieldDiff,
  type RecentMatch,
} from "../mygo";
import { t, useI18n, type TKey } from "../i18n";
import { useInterval, useMountTask, useMyGoEvent } from "../framework/hooks";
import { cls, errText } from "../utils/format";
import { Icon } from "../components/icons";
import { Modal, Spinner, StatusDot } from "../components/ui";
import type { Toast } from "../profiles/model";

const REASONS = [
  "missed_kill",
  "extra_kill",
  "assist_wrong",
  "death_wrong",
  "map_context_wrong",
  "other",
] as const;

const REASON_KEY: Record<(typeof REASONS)[number], TKey> = {
  missed_kill: "live.feedback.reason.missedKill",
  extra_kill: "live.feedback.reason.extraKill",
  assist_wrong: "live.feedback.reason.assistWrong",
  death_wrong: "live.feedback.reason.deathWrong",
  map_context_wrong: "live.feedback.reason.mapContextWrong",
  other: "live.feedback.reason.other",
};

function timeLabel(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/** Pre-fill the reasons the aligned diff already proves, so "supplement"
 * starts from the actual error instead of an empty form. */
function reasonsFromDiffs(diffs: MatchFieldDiff[]): string[] {
  const out = new Set<string>();
  for (const diff of diffs) {
    if (diff.match) continue;
    if (diff.field === "kills") out.add(diff.delta < 0 ? "missed_kill" : "extra_kill");
    if (diff.field === "assists") out.add("assist_wrong");
    if (diff.field === "deaths") out.add("death_wrong");
  }
  return [...out];
}

export function RecentMatchesCard({
  notify,
  onOpenSettings,
}: {
  notify: (kind: Toast["kind"], message: string) => void;
  onOpenSettings: () => void;
}) {
  const { locale } = useI18n();
  const [matches, setMatches] = useState<RecentMatch[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedbackFor, setFeedbackFor] = useState<RecentMatch | null>(null);
  const lastActive = useRef<boolean | null>(null);
  const refreshTimer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      setMatches(await S3SI.liveMatches());
    } catch {
      // The card is optional; a failure leaves the previous rows visible.
    } finally {
      setLoading(false);
    }
  }, []);

  useMountTask(refresh);
  useInterval(() => void refresh(), 15000);

  useMyGoEvent(events.liveChanged, (status) => {
    const active = status.health?.active ?? false;
    if (lastActive.current === true && !active) {
      // Give s3si a moment to export the battle and the alignment one read.
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null;
        void refresh();
      }, 1200);
    }
    lastActive.current = active;
  });

  const rows = matches.slice(0, 8);

  return (
    <section className="card live-recent-card">
      <div className="card-head live-recent-head">
        <div>
          <h3>{t("live.recent.title")}</h3>
          <p className="card-hint">{t("live.recent.hint")}</p>
        </div>
        <button type="button" className="btn small ghost" onClick={() => void refresh()}>
          <Icon name="refresh" size={15} />
          {t("live.refresh")}
        </button>
      </div>

      {loading ? (
        <div className="live-recent-loading"><Spinner /></div>
      ) : rows.length === 0 ? (
        <div className="live-recent-empty">
          <Icon name="broadcast" size={18} />
          <div>
            <strong>{t("live.recent.emptyTitle")}</strong>
            <p>{t("live.recent.emptyHint")}</p>
          </div>
        </div>
      ) : (
        <ul className="live-match-list">
          {rows.map((match) => {
            const diffs = match.diffs ?? [];
            const truth = match.truth ?? null;
            const hasTruth = truth !== null;
            const hasDiff = diffs.some((diff) => !diff.match);
            const autoReported = hasTruth && hasDiff && match.telemetry === "sent";
            const resultTone = !truth
              ? "idle"
              : truth.result === "WIN"
                ? "win"
                : truth.result === "LOSE"
                  ? "lose"
                  : "draw";
            const resultText = !truth
              ? t("live.recent.pending")
              : truth.result === "WIN"
                ? t("live.recent.win")
                : truth.result === "LOSE"
                  ? t("live.recent.lose")
                  : truth.result || t("live.recent.unknown");
            const statusTone = autoReported ? "ok" : hasTruth && hasDiff ? "warn" : "idle";
            const statusText = autoReported
              ? t("live.recent.autoReported")
              : hasTruth
                ? t("live.recent.aligned")
                : t("live.recent.pending");
            const diffItems = diffs
              .filter((diff) => !diff.match)
              .map((diff) => ({
                key: diff.field,
                label: diff.field === "kills" ? "K" : diff.field === "deaths" ? "D" : "A",
                delta: diff.delta,
              }));
            return (
              <li key={match.sampleId} className={cls("live-match-row", hasTruth && "aligned")}>
                <span className={cls("live-match-result", resultTone)}>{resultText}</span>
                <div className="live-match-main">
                  <div className="live-match-title">
                    <strong>
                      {truth
                        ? [truth.stage, truth.rule].filter(Boolean).join(" · ")
                        : t("live.recent.recognizedMatch")}
                    </strong>
                    {truth?.weapon ? <span>{truth.weapon}</span> : null}
                  </div>
                  <div className="live-match-sub">
                    <span>{timeLabel(match.startedAt, locale)}</span>
                    <span className="dot-sep">·</span>
                    <span>
                      {t("live.recent.team", {
                        kills: match.teamKills,
                        deaths: match.teamDeaths,
                      })}
                    </span>
                  </div>
                </div>
                <div className="live-match-score">
                  <strong>
                    {match.recognized.kills} / {match.recognized.deaths} / {match.recognized.assists}
                  </strong>
                  <small>K / D / A</small>
                  {!truth ? (
                    <div className="live-match-waiting">{t("live.recent.waitingAlign")}</div>
                  ) : !hasDiff ? (
                    <div className="live-match-exact">
                      <Icon name="check" size={12} />
                      {t("live.recent.exact")}
                    </div>
                  ) : (
                    <div className="live-match-truth">
                      <span>
                        {t("live.recent.truth")} {truth.kills} / {truth.deaths} / {truth.assists}
                      </span>
                      {diffItems.map((diff) => (
                        <em key={diff.key}>
                          {diff.label} {diff.delta > 0 ? "+" : ""}
                          {diff.delta}
                        </em>
                      ))}
                    </div>
                  )}
                </div>
                <div className="live-match-side">
                  <span className={cls("live-match-status", statusTone)}>
                    <StatusDot tone={statusTone} />
                    {statusText}
                  </span>
                  <button
                    type="button"
                    className="live-match-action live-recent-feedback"
                    onClick={() => setFeedbackFor(match)}
                  >
                    {autoReported ? t("live.recent.details") : t("live.recent.feedback")}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="live-recent-foot">
        <span>{t("live.recent.privacy")}</span>
        <button type="button" className="text-btn" onClick={onOpenSettings}>
          {t("live.recent.manage")}
        </button>
      </div>

      {feedbackFor ? (
        <MatchFeedbackDialog
          match={feedbackFor}
          autoReported={
            feedbackFor.telemetry === "sent" &&
            (feedbackFor.diffs ?? []).some((diff) => !diff.match)
          }
          onClose={() => setFeedbackFor(null)}
          onSubmitted={(sampleId, status) => {
            setFeedbackFor(null);
            setMatches((list) =>
              list.map((item) => (item.sampleId === sampleId ? { ...item, feedbackAt: new Date().toISOString() } : item)),
            );
            notify(
              "success",
              status === "duplicate"
                ? t("live.feedback.duplicate")
                : t("live.feedback.submitted"),
            );
          }}
          notify={notify}
        />
      ) : null}
    </section>
  );
}

function MatchFeedbackDialog({
  match,
  autoReported,
  onClose,
  onSubmitted,
  notify,
}: {
  match: RecentMatch;
  autoReported: boolean;
  onClose: () => void;
  onSubmitted: (sampleId: string, status: string) => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [reasons, setReasons] = useState<string[]>(() =>
    reasonsFromDiffs(match.diffs ?? [])
  );
  const [note, setNote] = useState("");
  const [vodUrl, setVodUrl] = useState("");
  const [vodTimestamp, setVodTimestamp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const toggleReason = (reason: string) => {
    setReasons((list) => (list.includes(reason) ? list.filter((item) => item !== reason) : [...list, reason]));
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    const input: MatchFeedbackInput = {
      sampleId: match.sampleId,
      reasons,
      note,
      vodUrl,
      vodTimestamp,
    };
    try {
      const result = await S3SI.submitMatchFeedback(input);
      onSubmitted(result.sampleId, result.status);
    } catch (err) {
      const message = errText(err);
      setError(message);
      notify("error", message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={autoReported ? t("live.feedback.titleDetails") : t("live.feedback.title")}
      subtitle={autoReported ? t("live.feedback.subtitleDetails") : t("live.feedback.subtitle")}
      onClose={onClose}
    >
      <div className="feedback-dialog">
        <div className="feedback-summary">
          <div className="feedback-summary-item">
            <span>{t("live.feedback.recognized")}</span>
            <strong>
              K {match.recognized.kills} / D {match.recognized.deaths} / A {match.recognized.assists}
            </strong>
          </div>
          {match.truth ? (
            <div className="feedback-summary-item">
              <span>{t("live.feedback.truth")}</span>
              <strong>
                K {match.truth.kills} / D {match.truth.deaths} / A {match.truth.assists}
              </strong>
            </div>
          ) : null}
        </div>
        {autoReported ? (
          <p className="feedback-auto-note">
            <Icon name="check" size={14} />
            {t("live.feedback.autoNote")}
          </p>
        ) : null}

        <div className="feedback-field">
          <span>{t("live.feedback.reasons")}</span>
          <div className="feedback-reasons">
            {REASONS.map((reason) => {
              const active = reasons.includes(reason);
              return (
                <button
                  key={reason}
                  type="button"
                  className={cls("feedback-reason", active && "active")}
                  aria-pressed={active}
                  onClick={() => toggleReason(reason)}
                >
                  {active ? <Icon name="check" size={13} /> : null}
                  {t(REASON_KEY[reason])}
                </button>
              );
            })}
          </div>
        </div>

        <label className="feedback-field">
          <span>{t("live.feedback.note")}</span>
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t("live.feedback.notePlaceholder")}
            rows={3}
            maxLength={1000}
          />
        </label>

        <div className="feedback-vod">
          <label className="feedback-field">
            <span>{t("live.feedback.vodUrl")}</span>
            <input
              type="url"
              value={vodUrl}
              onChange={(event) => setVodUrl(event.target.value)}
              placeholder="https://www.bilibili.com/video/…"
              spellCheck={false}
            />
          </label>
          <label className="feedback-field feedback-time">
            <span>{t("live.feedback.vodTime")}</span>
            <input
              type="text"
              value={vodTimestamp}
              onChange={(event) => setVodTimestamp(event.target.value)}
              placeholder="12:34"
              inputMode="numeric"
              spellCheck={false}
            />
          </label>
        </div>
        <p className="feedback-hint">{t("live.feedback.vodHint")}</p>

        {error ? <p className="feedback-error">{error}</p> : null}

        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn primary" onClick={() => void submit()} disabled={busy}>
            {busy ? <Spinner size={14} /> : <Icon name="send" size={15} />}
            {busy ? t("live.feedback.sending") : autoReported ? t("live.feedback.submitDetails") : t("live.feedback.submit")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
