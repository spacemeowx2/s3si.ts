/**
 * Read Nintendo's own battle results through the existing SplatNet session.
 *
 * This adapter never logs in and never writes a token: it is handed the same
 * `Splatnet3` instance the uploader uses, so the profile on disk stays the
 * only place credentials live. A malformed detail row is skipped rather than
 * aborting the sync.
 */

import type { Splatnet3 } from "../splatnet3.ts";
import type { VsHistoryDetail } from "../types.ts";
import { truthFromSplatnet } from "./normalize.ts";
import type { TruthBattle } from "./types.ts";

/** The narrow SplatNet surface this module needs; tests inject a fake. */
export type SplatnetTruthPort = {
  recentBattleIds(limit: number): Promise<string[]>;
  battleDetail(id: string): Promise<VsHistoryDetail>;
};

export function splatnetPort(splatnet: Splatnet3): SplatnetTruthPort {
  return {
    async recentBattleIds(limit) {
      const resp = await splatnet.getLatestBattleHistoriesQuery();
      const groups = resp.latestBattleHistories?.historyGroups?.nodes ?? [];
      const ids: string[] = [];
      for (const group of groups) {
        for (const node of group?.historyDetails?.nodes ?? []) {
          if (node?.id) ids.push(node.id);
        }
      }
      return ids.slice(0, limit);
    },
    async battleDetail(id) {
      const resp = await splatnet.getBattleDetail(id);
      return resp.vsHistoryDetail;
    },
  };
}

export async function fetchSplatnetTruths(
  port: SplatnetTruthPort,
  { limit = 5, now = new Date() }: { limit?: number; now?: Date } = {},
): Promise<TruthBattle[]> {
  const ids = await port.recentBattleIds(limit);
  const truths: TruthBattle[] = [];
  for (const id of ids) {
    try {
      truths.push(truthFromSplatnet(await port.battleDetail(id), now));
    } catch {
      // A battle that cannot be read is skipped, not fatal.
    }
  }
  return truths;
}
