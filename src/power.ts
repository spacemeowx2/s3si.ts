import { PowerBefore, VsHistoryDetail } from "./types.ts";

function selfWeaponId(detail: VsHistoryDetail): string | undefined {
  return detail.myTeam.players.find((p) => p.isMyself)?.weapon.id;
}

/**
 * SplatNet 3 only reports the power values *after* a battle (`weaponPower` /
 * `bankaraPower.power`). stat.ink also accepts the value before the battle, and
 * for two consecutive battles of the same Anarchy session the previous battle's
 * "after" value is exactly what matchmaking used for the current one.
 *
 * This function derives that link from two real SplatNet 3 responses. It never
 * interpolates, guesses or reuses values across sessions:
 *
 * - the lobby mode must match (Series vs Open powers are unrelated),
 * - a Series Weapon Power is only chained when both battles used the same
 *   weapon (the stat is per weapon),
 * - a missing "after" value on either side means "unknown", not zero.
 */
export function resolvePowerBefore(
  detail: VsHistoryDetail,
  previousDetail: VsHistoryDetail | null | undefined,
): PowerBefore | null {
  const current = detail.bankaraMatch;
  if (!current || !previousDetail) return null;
  const previous = previousDetail.bankaraMatch;
  if (!previous || current.mode !== previous.mode) {
    return null;
  }

  if (current.mode === "CHALLENGE") {
    if (typeof current.weaponPower !== "number") return null;
    if (typeof previous.weaponPower !== "number") return null;
    if (
      selfWeaponId(detail) === undefined ||
      selfWeaponId(detail) !== selfWeaponId(previousDetail)
    ) {
      return null;
    }
    return { seriesWeaponPower: previous.weaponPower };
  }

  if (
    typeof current.bankaraPower?.power !== "number" ||
    typeof previous.bankaraPower?.power !== "number"
  ) {
    return null;
  }
  return { bankaraPower: previous.bankaraPower.power };
}
