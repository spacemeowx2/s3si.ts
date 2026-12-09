import type { BattleRecord } from "../mygo";
import { t } from "../i18n";
import { cls, fmtClock } from "../utils/format";
import {
  battleBossLabel,
  battleModeLabel,
  battleResultLabel,
  battleRuleLabel,
  battleStageLabel,
  battleTone,
  battleWeaponLabel,
  fmtBattleDuration,
} from "./battles";

/** One human-readable battle row shared by the home surface and history tab. */
export function BattleRow({
  record,
  compact,
  onOpen,
}: {
  record: BattleRecord;
  compact?: boolean;
  onOpen: () => void;
}) {
  const tone = battleTone(record);
  return (
    <button
      type="button"
      className={cls("battle-row", `battle-${tone}`, compact && "battle-row-compact")}
      onClick={onOpen}
      title={t("battles.openDetail")}
    >
      <span className="battle-result">{battleResultLabel(record)}</span>
      <div className="battle-main">
        <div className="battle-title">
          <strong>{battleRuleLabel(record)}</strong>
          <span className="battle-stage">{battleStageLabel(record)}</span>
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
              <span>{battleBossLabel(record)}</span>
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
      <span className="battle-weapon" title={battleWeaponLabel(record.weaponId, record.weapon)}>
        {battleWeaponLabel(record.weaponId, record.weapon) || "—"}
      </span>
    </button>
  );
}
