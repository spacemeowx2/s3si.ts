import { assertEquals } from "../dev_deps.ts";
import { resolvePowerBefore } from "./power.ts";
import { VsHistoryDetail } from "./types.ts";

type PowerFields = {
  mode: "CHALLENGE" | "OPEN";
  weaponPower?: number | null;
  bankaraPower?: number | null;
  weapon?: string;
};

function detail({
  mode,
  weaponPower = null,
  bankaraPower = null,
  weapon = "Weapon-47",
}: PowerFields): VsHistoryDetail {
  return {
    myTeam: {
      players: [{ isMyself: true, weapon: { id: weapon } }],
    },
    bankaraMatch: {
      mode,
      earnedUdemaePoint: null,
      bankaraPower: bankaraPower === null ? null : { power: bankaraPower },
      weaponPower,
    },
  } as unknown as VsHistoryDetail;
}

Deno.test("resolvePowerBefore chains Series Weapon Power", () => {
  const current = detail({ mode: "CHALLENGE", weaponPower: 1726.7 });
  const previous = detail({ mode: "CHALLENGE", weaponPower: 1681.3 });

  assertEquals(resolvePowerBefore(current, previous), {
    seriesWeaponPower: 1681.3,
  });
});

Deno.test("resolvePowerBefore refuses to chain across weapons", () => {
  const current = detail({
    mode: "CHALLENGE",
    weaponPower: 1726.7,
    weapon: "Weapon-47",
  });
  const previous = detail({
    mode: "CHALLENGE",
    weaponPower: 1681.3,
    weapon: "Weapon-10",
  });

  assertEquals(resolvePowerBefore(current, previous), null);
});

Deno.test("resolvePowerBefore refuses to chain across lobbies", () => {
  const current = detail({ mode: "CHALLENGE", weaponPower: 1726.7 });
  const previous = detail({ mode: "OPEN", bankaraPower: 1681.3 });

  assertEquals(resolvePowerBefore(current, previous), null);
});

Deno.test("resolvePowerBefore requires both after values", () => {
  const current = detail({ mode: "CHALLENGE", weaponPower: 1726.7 });
  const previous = detail({ mode: "CHALLENGE", weaponPower: null });

  assertEquals(resolvePowerBefore(current, previous), null);
});

Deno.test("resolvePowerBefore returns null without a previous battle", () => {
  const current = detail({ mode: "CHALLENGE", weaponPower: 1726.7 });

  assertEquals(resolvePowerBefore(current, null), null);
  assertEquals(resolvePowerBefore(current, undefined), null);
});

Deno.test("resolvePowerBefore chains Anarchy (Open) power", () => {
  const current = detail({ mode: "OPEN", bankaraPower: 2345.6 });
  const previous = detail({ mode: "OPEN", bankaraPower: 2300.5 });

  assertEquals(resolvePowerBefore(current, previous), {
    bankaraPower: 2300.5,
  });
});

Deno.test("resolvePowerBefore does not invent Open power", () => {
  const current = detail({ mode: "OPEN", bankaraPower: null });
  const previous = detail({ mode: "OPEN", bankaraPower: 2300.5 });

  assertEquals(resolvePowerBefore(current, previous), null);
});

Deno.test("resolvePowerBefore ignores non-Anarchy battles", () => {
  const current = {
    myTeam: { players: [{ isMyself: true, weapon: { id: "Weapon-47" } }] },
    bankaraMatch: null,
  } as unknown as VsHistoryDetail;

  assertEquals(resolvePowerBefore(current, null), null);
});
