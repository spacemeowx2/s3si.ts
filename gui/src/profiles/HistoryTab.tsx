import { useState } from "react";
import { S3SI, type BattleRecord, type HistoryView, type ProfileView } from "../mygo";
import { t } from "../i18n";
import { errText, fmtDay } from "../utils/format";
import { Icon } from "../components/icons";
import { Spinner } from "../components/ui";
import { BattleRow } from "./BattleRow";
import { battleWinRate } from "./battles";
import { toProfileInput, type Toast } from "./model";

function groupByDay(items: BattleRecord[]) {
  const groups: Array<{ key: string; label: string; items: BattleRecord[] }> = [];
  for (const record of items) {
    const key = record.playedAt || "unknown";
    const last = groups[groups.length - 1];
    if (last && last.key === key.slice(0, 10)) last.items.push(record);
    else {
      groups.push({ key: key.slice(0, 10), label: fmtDay(record.playedAt), items: [record] });
    }
  }
  return groups;
}

/**
 * User-facing battle history. It reads the local export directory through the
 * backend instead of showing raw uploader output: outcome, mode, stage, K/D and
 * weapon per battle, grouped by day, with a one-click way to turn on local
 * export for profiles that predate the default.
 */
export function HistoryTab({
  profile,
  history,
  loading,
  error,
  onRefresh,
  onSaved,
  onOpenFolder,
  onRun,
  onOpenBattle,
  notify,
}: {
  profile: ProfileView;
  history: HistoryView | null;
  loading: boolean;
  error: unknown;
  onRefresh: () => void;
  onSaved: (profile: ProfileView) => void;
  onOpenFolder: () => void;
  onRun: () => void;
  onOpenBattle: (record: BattleRecord) => void;
  notify: (kind: Toast["kind"], message: string) => void;
}) {
  const [enabling, setEnabling] = useState(false);
  const localExport = profile.exporters.includes("file");
  const items = history?.items ?? [];
  const stats = battleWinRate(items);
  const groups = groupByDay(items);

  const enableLocalExport = async () => {
    if (enabling) return;
    setEnabling(true);
    try {
      const saved = await S3SI.saveProfile(
        toProfileInput(profile, {
          exporters: [...profile.exporters.filter((name) => name !== "file"), "file"],
        }),
      );
      onSaved(saved);
      notify("success", t("battles.exportEnabled"));
      onRefresh();
    } catch (err) {
      notify("error", errText(err));
    } finally {
      setEnabling(false);
    }
  };

  return (
    <div className="history">
      <section className="card history-card">
        <div className="history-head">
          <div>
            <h3>{t("battles.title")}</h3>
            <p className="card-hint">{t("battles.hint")}</p>
          </div>
          <div className="history-actions">
            <button type="button" className="btn small ghost" onClick={onRefresh} disabled={loading}>
              {loading ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}
              {t("battles.refresh")}
            </button>
            <button type="button" className="btn small ghost" onClick={onOpenFolder}>
              <Icon name="folder" size={15} />
              {t("battles.openFolder")}
            </button>
          </div>
        </div>

        {loading ? (
          <div className="history-skeleton" aria-hidden="true">
            {[0, 1, 2, 3].map((row) => (
              <div key={row} className="history-skeleton-row">
                <span className="skeleton skeleton-pill" />
                <span className="skeleton skeleton-line" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="history-empty">
            <span className="history-empty-icon">
              <Icon name="alert" size={22} />
            </span>
            <strong>{t("battles.loadFailedTitle")}</strong>
            <p>{t("battles.loadFailed", { error: errText(error) })}</p>
            <button type="button" className="btn small" onClick={onRefresh}>
              <Icon name="refresh" size={15} />
              {t("battles.retry")}
            </button>
          </div>
        ) : !localExport && items.length === 0 ? (
          <div className="history-empty">
            <span className="history-empty-icon">
              <Icon name="download" size={22} />
            </span>
            <strong>{t("battles.exportOffTitle")}</strong>
            <p>{t("battles.exportOffHint")}</p>
            <button
              type="button"
              className="btn primary"
              onClick={() => void enableLocalExport()}
              disabled={enabling}
            >
              {enabling ? <Spinner /> : <Icon name="download" />}
              {t("battles.exportEnable")}
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="history-empty">
            <span className="history-empty-icon">
              <Icon name="terminal" size={22} />
            </span>
            <strong>{t("battles.emptyTitle")}</strong>
            <p>{t("battles.emptyHint")}</p>
            <button type="button" className="btn small primary" onClick={onRun} disabled={profile.running}>
              <Icon name="upload" size={15} />
              {t("overview.uploadNow")}
            </button>
          </div>
        ) : (
          <>
            {!localExport ? (
              <div className="history-banner">
                <Icon name="info" size={15} />
                <span>{t("battles.exportOffBanner")}</span>
                <button type="button" className="text-btn" onClick={() => void enableLocalExport()} disabled={enabling}>
                  {t("battles.exportEnable")}
                </button>
              </div>
            ) : null}
            <dl className="history-summary">
              <div>
                <dt>{t("battles.summaryTotal")}</dt>
                <dd>{history?.total ?? items.length}</dd>
                <span>{t("battles.summaryTotalHint")}</span>
              </div>
              <div>
                <dt>{t("battles.summaryRate")}</dt>
                <dd>{stats.rate === null ? "—" : `${stats.rate}%`}</dd>
                <span>{t("battles.summaryRecord", { wins: stats.wins, losses: stats.losses })}</span>
              </div>
              <div>
                <dt>{t("battles.summaryKd")}</dt>
                <dd>{stats.kd}</dd>
                <span>{t("battles.summaryKdHint", { kills: stats.kills, deaths: stats.deaths })}</span>
              </div>
            </dl>

            <div className="history-list">
              {groups.map((group) => (
                <section key={group.key} className="history-day">
                  <h4>{group.label}</h4>
                  {group.items.map((record, index) => (
                    <BattleRow
                      key={`${record.id}-${index}`}
                      record={record}
                      onOpen={() => onOpenBattle(record)}
                    />
                  ))}
                </section>
              ))}
            </div>

            {history && history.total > items.length ? (
              <p className="history-foot">
                {t("battles.showingOf", { shown: items.length, total: history.total })}
              </p>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
