import type { BattlePlayer, BattleRecord, BattleTeam } from "../mygo";
import { t } from "../i18n";
import { cls, fmtDateTime } from "../utils/format";
import { Modal } from "../components/ui";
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

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="battle-detail-stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function judgementLabel(judgement: string): string {
  switch (judgement) {
    case "WIN":
      return t("battles.result.win");
    case "DRAW":
      return t("battles.result.draw");
    case "LOSE":
    case "DEEMED_LOSE":
    case "EXEMPTED_LOSE":
      return t("battles.result.lose");
    default:
      return judgement;
  }
}

function Team({ team, label }: { team: BattleTeam; label: string }) {
  const paint = team.paintRatio === null ? null : (team.paintRatio * 100).toFixed(1);
  return (
    <section className={cls("battle-team", team.judgement === "WIN" && "battle-team-win")}>
      <header className="battle-team-head">
        <span className={cls("battle-result", team.judgement === "WIN" && "is-win")}>
          {judgementLabel(team.judgement)}
        </span>
        <strong>{label}</strong>
        <span className="battle-team-score">
          {paint !== null
            ? t("battleDetail.teamPaint", { percent: paint })
            : team.score !== null
              ? t("battleDetail.score", { score: team.score })
              : ""}
        </span>
      </header>
      <div className="battle-player battle-player-head">
        <span>{t("battleDetail.player")}</span>
        <span>{t("battleDetail.weapon")}</span>
        <span>K/D/A</span>
        <span>{t("battleDetail.specials")}</span>
        <span>{t("battleDetail.paint")}</span>
      </div>
      {team.players.map((player: BattlePlayer, index) => (
        <div
          key={`${player.name}-${index}`}
          className={cls("battle-player", player.isMyself && "battle-player-self")}
        >
          <span className="battle-player-name">
            {player.name}
            {player.isMyself ? <em>{t("battleDetail.you")}</em> : null}
          </span>
          <span className="battle-player-weapon">{battleWeaponLabel(player.weaponId, player.weapon)}</span>
          <span className="battle-player-kda">
            {player.kills}/{player.deaths}/{player.assists}
          </span>
          <span>{player.specials}</span>
          <span>{player.paint}p</span>
        </div>
      ))}
    </section>
  );
}

function VsDetail({ record }: { record: BattleRecord }) {
  return (
    <>
      <div className="battle-detail-stats">
        <Stat label={t("battleDetail.kills")} value={record.kills} />
        <Stat label={t("battleDetail.deaths")} value={record.deaths} />
        <Stat label={t("battleDetail.assists")} value={record.assists} />
        <Stat label={t("battleDetail.specials")} value={record.specials} />
      </div>
      <div className="battle-detail-weapon">
        <span>{t("battleDetail.weapon")}</span>
        <strong>{battleWeaponLabel(record.weaponId, record.weapon)}</strong>
      </div>
      {record.awards.length > 0 ? (
        <div className="battle-detail-section">
          <h4>{t("battleDetail.awards")}</h4>
          <div className="battle-detail-awards">
            {record.awards.map((award) => (
              <span key={award} className="chip chip-accent">{award}</span>
            ))}
          </div>
        </div>
      ) : null}
      <div className="battle-detail-teams">
        <Team team={record.myTeam} label={t("battleDetail.myTeam")} />
        {record.otherTeams.map((team, index) => (
          <Team key={`team-${index}`} team={team} label={t("battleDetail.opponents")} />
        ))}
      </div>
    </>
  );
}

function waterLabel(level: number): string {
  if (level === 0) return t("battleDetail.waterLow");
  if (level === 2) return t("battleDetail.waterHigh");
  return t("battleDetail.waterMid");
}

function CoopDetail({ record }: { record: BattleRecord }) {
  return (
    <>
      <div className="battle-detail-stats">
        <Stat label={t("battleDetail.goldenEggs")} value={record.goldenEggs} />
        <Stat label={t("battleDetail.powerEggs")} value={record.powerEggs} />
        <Stat label={t("battleDetail.rescues")} value={record.members[0]?.rescues ?? 0} />
        <Stat label={t("battleDetail.defeated")} value={record.members[0]?.defeated ?? 0} />
      </div>
      <div className="battle-detail-facts">
        {record.grade ? <span className="chip">{record.grade}</span> : null}
        {record.boss ? <span className="chip">{battleBossLabel(record)}</span> : null}
        {record.dangerRate > 0 ? (
          <span className="chip">{t("battleDetail.dangerRate", { percent: Math.round(record.dangerRate * 100) })}</span>
        ) : null}
        {record.jobScore > 0 ? (
          <span className="chip">{t("battleDetail.jobScore")} {record.jobScore}</span>
        ) : null}
      </div>

      <div className="battle-detail-section">
        <h4>{t("battleDetail.members")}</h4>
        <div className="battle-coop-members">
          {record.members.map((member, index) => (
            <div key={`${member.name}-${index}`} className={cls("battle-coop-member", index === 0 && "battle-player-self")}>
              <span className="battle-player-name">{member.name}</span>
              <span className="battle-player-weapon">
                {battleWeaponLabel("", member.weapon) || "—"}
              </span>
              <span>{t("battleDetail.goldenCount", { count: member.goldenEggs })}</span>
              <span>{member.powerEggs}p</span>
              <span>{t("battleDetail.rescues")} {member.rescues}</span>
              <span>{t("battleDetail.defeated")} {member.defeated}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="battle-detail-section">
        <h4>{t("battleDetail.waves")}</h4>
        {record.coopWaves.length === 0 ? (
          <p className="card-hint">{t("battleDetail.noWaves")}</p>
        ) : (
          <div className="battle-waves">
            {record.coopWaves.map((wave) => (
              <div key={wave.number} className="battle-wave">
                <strong>{t("battleDetail.wave", { wave: wave.number })}</strong>
                <span>{wave.event || "—"}</span>
                <span>{t("battleDetail.delivered", { delivered: wave.delivered, quota: wave.quota })}</span>
                <span>{t("battleDetail.goldenCount", { count: wave.golden })}</span>
                <span>{waterLabel(wave.water)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

/** Full battle breakdown opened from a history row. */
export function BattleDetailDialog({ record, onClose }: { record: BattleRecord; onClose: () => void }) {
  const tone = battleTone(record);
  return (
    <Modal
      title={battleRuleLabel(record)}
      subtitle={`${battleStageLabel(record)} · ${fmtDateTime(record.playedAt)}`}
      onClose={onClose}
      wide
    >
      <div className={cls("battle-detail", `battle-${tone}`)}>
        <div className="battle-detail-hero">
          <span className="battle-result">{battleResultLabel(record)}</span>
          <div className="battle-detail-hero-facts">
            {record.kind === "VS" ? <span>{battleModeLabel(record)}</span> : null}
            {record.kind === "VS" && record.duration > 0 ? (
              <span>{fmtBattleDuration(record.duration)}</span>
            ) : null}
            {record.kind === "VS" && record.knockout && record.knockout !== "NEITHER" ? (
              <span>KO</span>
            ) : null}
          </div>
        </div>

        {record.kind === "VS" ? <VsDetail record={record} /> : <CoopDetail record={record} />}
      </div>
    </Modal>
  );
}
