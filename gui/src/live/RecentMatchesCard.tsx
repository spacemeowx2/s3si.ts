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

function metricTone(value: number): string {
  return value === 0 ? "ok" : value > 0 ? "over" : "under";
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

function Metric({
  label,
  local,
  truth,
  delta,
}: {
  label: string;
  local: number;
  truth: number | null;
  delta: number | null;
}) {
  const known = truth !== null;
  return (
    <div className={cls("live-recent-metric", known && (delta === 0 ? "match" : "mismatch"))}>
      <span className="live-recent-metric-label">{label}</span>
      <strong>{local}</strong>
      {known ? (
        <span className="live-recent-metric-truth">
          <span className="live-recent-metric-arrow" aria-hidden="true">→</span>
          {truth}
          {delta !== null && delta !== 0 ? (
            <em className={`live-recent-delta ${metricTone(delta)}`}>
              {delta > 0 ? "+" : ""}
              {delta}
            </em>
          ) : (
            <Icon name="check" size={12} />
          )}
        </span>
      ) : null}
    </div>
  );
}

export function RecentMatchesCard({ notify }: { notify: (kind: Toast["kind"], message: string) => void }) {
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
      <div className="card-head">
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
        <ul className="live-recent-list">
          {rows.map((match) => {
            const diffs = match.diffs ?? [];
            const truth = match.truth ?? null;
            const killDiff = diffs.find((diff) => diff.field === "kills") ?? null;
            const deathDiff = diffs.find((diff) => diff.field === "deaths") ?? null;
            const assistDiff = diffs.find((diff) => diff.field === "assists") ?? null;
            const hasTruth = truth !== null;
            const hasDiff = diffs.some((diff) => !diff.match);
            const autoReported = hasTruth && hasDiff && match.telemetry === "sent";
            return (
              <li key={match.sampleId} className={cls("live-recent-row", hasTruth && "aligned")}>
                <div className="live-recent-row-head">
                  <span className="live-recent-time">{timeLabel(match.startedAt, locale)}</span>
                  {truth ? (
                    <span
                      className={cls(
                        "live-recent-result",
                        truth.result === "WIN" ? "win" : truth.result === "LOSE" ? "lose" : "draw",
                      )}
                    >
                      {truth.result === "WIN"
                        ? t("live.recent.win")
                        : truth.result === "LOSE"
                          ? t("live.recent.lose")
                          : truth.result || t("live.recent.unknown")}
                    </span>
                  ) : null}
                  <span className="live-recent-stage">
                    {truth
                      ? [truth.stage, truth.rule].filter(Boolean).join(" · ")
                      : t("live.recent.waitingTruth")}
                  </span>
                  {hasTruth ? (
                    !hasDiff ? (
                      <span className="live-recent-badge ok">
                        <StatusDot tone="ok" />
                        {t("live.recent.exact")}
                      </span>
                    ) : autoReported ? (
                      <span className="live-recent-badge ok">
                        <StatusDot tone="ok" />
                        {t("live.recent.autoReported")}
                      </span>
                    ) : (
                      <span className="live-recent-badge warn">
                        <StatusDot tone="warn" />
                        {t("live.recent.diff")}
                      </span>
                    )
                  ) : (
                    <span className="live-recent-badge idle">
                      <StatusDot tone="idle" />
                      {t("live.recent.localOnly")}
                    </span>
                  )}
                </div>

                <div className="live-recent-body">
                  <div className="live-recent-metrics">
                    <Metric
                      label={t("live.recent.kills")}
                      local={match.recognized.kills}
                      truth={truth?.kills ?? null}
                      delta={killDiff?.delta ?? null}
                    />
                    <Metric
                      label={t("live.recent.deaths")}
                      local={match.recognized.deaths}
                      truth={truth?.deaths ?? null}
                      delta={deathDiff?.delta ?? null}
                    />
                    <Metric
                      label={t("live.recent.assists")}
                      local={match.recognized.assists}
                      truth={truth?.assists ?? null}
                      delta={assistDiff?.delta ?? null}
                    />
                  </div>
                  <div className="live-recent-side">
                    <span className="live-recent-team">
                      {t("live.recent.team", {
                        kills: match.teamKills,
                        deaths: match.teamDeaths,
                      })}
                    </span>
                    {truth ? (
                      <span className="live-recent-special">
                        {t("live.recent.specials", {
                          count: truth.specials,
                          weapon: truth.weapon || "—",
                        })}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="btn small ghost live-recent-feedback"
                      onClick={() => setFeedbackFor(match)}
                    >
                      <Icon name="flag" size={14} />
                      {autoReported ? t("live.recent.details") : t("live.recent.feedback")}
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="live-recent-privacy">{t("live.recent.privacy")}</p>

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
          <span>
            {t("live.feedback.recognized")} <strong>K {match.recognized.kills} / D {match.recognized.deaths} / A {match.recognized.assists}</strong>
          </span>
          {match.truth ? (
            <span>
              {t("live.feedback.truth")} <strong>K {match.truth.kills} / D {match.truth.deaths} / A {match.truth.assists}</strong>
            </span>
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
