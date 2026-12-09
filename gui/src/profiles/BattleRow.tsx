import type { BattleRecord } from "../mygo";
import { t } from "../i18n";
import { cls, fmtClock } from "../utils/format";
import {
  battleModeLabel,
  battleResultLabel,
  battleRuleLabel,
  battleTone,
  fmtBattleDuration,
} from "./battles";

/** One human-readable battle row shared by the home surface and history tab. */
export function BattleRow({
  record,
  compact,
}: {
  record: BattleRecord;
  compact?: boolean;
}) {
  const tone = battleTone(record);
  return (
    <div className={cls("battle-row", `battle-${tone}`, compact && "battle-row-compact")}>
      <span className="battle-result">{battleResultLabel(record)}</span>
      <div className="battle-main">
        <div className="battle-title">
          <strong>{battleRuleLabel(record)}</strong>
          <span className="battle-stage">{record.stage}</span>
        </div>
        <div className="battle-sub">
          {record.kind === "VS" ? (
            <>
              <span>{battleModeLabel(record)}</span>
              <span className="dot-sep">·</span>
            </>
          ) : null}
          <span>{fmtClock(record.playedAt)}</span>
          {record.kind === "VS" && record.duration > 0 ? (
            <>
              <span className="dot-sep">·</span>
              <span>{fmtBattleDuration(record.duration)}</span>
            </>
          ) : null}
          {record.kind === "COOP" && record.grade ? (
            <>
              <span className="dot-sep">·</span>
              <span>{record.grade}</span>
            </>
          ) : null}
          {record.kind === "COOP" && record.boss ? (
            <>
              <span className="dot-sep">·</span>
              <span>{record.boss}</span>
            </>
          ) : null}
          {record.kind === "COOP" && !record.cleared ? (
            <>
              <span className="dot-sep">·</span>
              <span>{t("battles.waves", { wave: record.waves })}</span>
            </>
          ) : null}
        </div>
      </div>
      <div className="battle-score">
        {record.kind === "VS" ? (
          <>
            <strong>
              {record.kills}
              <span> / </span>
              {record.deaths}
            </strong>
            <small>{t("battles.kd")}</small>
          </>
        ) : (
          <>
            <strong>{record.goldenEggs}</strong>
            <small>{t("battles.goldenEggs")}</small>
          </>
        )}
      </div>
      <span className="battle-weapon" title={record.weapon}>
        {record.weapon || "—"}
      </span>
    </div>
  );
}
