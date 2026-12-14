import { assertEquals } from "../../dev_deps.ts";
import {
  type MapRosterRead,
  type Probs2,
  type Probs3,
  RosterLedger,
} from "./roster.ts";
import { MAP_HOLD_SECONDS, MapSceneGate } from "./team.ts";

const A: Probs3 = { alive: 0.999, dead: 1e-9, covered: 0.001 };
const D: Probs3 = { alive: 1e-9, dead: 0.999, covered: 0.001 };

function row(enemy: Probs3[] = [A, A, A, A]): Probs3[] {
  return [A, A, A, A, ...enemy];
}

function plate(dead: boolean): Probs2 {
  return dead ? { alive: 1e-9, dead: 0.999 } : { alive: 0.999, dead: 1e-9 };
}

/** A map snapshot; `allyDead` only changes the signature, not the team kills. */
function mapRead(
  enemies: boolean[],
  allyDead = false,
): MapRosterRead {
  const badges = [
    plate(false),
    plate(allyDead),
    plate(false),
    plate(false),
  ];
  return {
    selfDead: false,
    deadSelf: allyDead ? 1 : 0,
    deadEnemy: enemies.filter(Boolean).length,
    enemyRows: enemies,
    badges,
    rows: enemies.map(plate),
  };
}

function holdHud(
  ledger: RosterLedger,
  start: number,
  seconds: number,
  reads: Probs3[],
): void {
  for (let i = 0; i < Math.round(seconds * 10); i++) {
    ledger.observe(start + i / 10, reads);
  }
}

Deno.test("one map blip during live play is not the map scene", () => {
  const gate = new MapSceneGate();
  assertEquals(gate.observe(0, true), "unknown");
  assertEquals(gate.observe(0.1, false), "hud");
});

Deno.test("two consecutive map frames latch the map scene", () => {
  const gate = new MapSceneGate();
  assertEquals(gate.observe(0, true), "unknown");
  assertEquals(gate.observe(0.1, true), "map");
  assertEquals(gate.observe(0.2, true), "map");
});

Deno.test("a hud flicker while the X-map is open reads neither screen", () => {
  const gate = new MapSceneGate();
  gate.observe(0, true);
  gate.observe(0.1, true);
  // The X-map's ally cards make the classifier say `hud` for ~1 s while the
  // map is still fully open; the top strip must not be read there.
  assertEquals(gate.observe(0.6, false), "unknown");
  assertEquals(gate.observe(0.9, false), "unknown");
  // The map is back: the first frame only restarts the enter run, no reads.
  assertEquals(gate.observe(1.0, true), "unknown");
  assertEquals(gate.observe(1.1, true), "map");
});

Deno.test("the hud resumes once the map hold expires", () => {
  const gate = new MapSceneGate();
  gate.observe(0, true);
  gate.observe(0.1, true);
  assertEquals(gate.observe(0.1 + MAP_HOLD_SECONDS - 0.1, false), "unknown");
  assertEquals(gate.observe(0.1 + MAP_HOLD_SECONDS + 0.1, false), "hud");
});

Deno.test("a map-card hud flicker cannot count an enemy death twice", () => {
  const gate = new MapSceneGate();
  const ledger = new RosterLedger();
  const feed = (
    t: number,
    kind: "map" | "hud",
    enemyDead: boolean,
    allyDead = false,
  ) => {
    const scene = gate.observe(t, kind === "map");
    if (scene === "map" && kind === "map") {
      ledger.observeMap(
        t,
        mapRead([false, enemyDead, false, false], allyDead),
      );
    } else if (scene === "hud" && kind === "hud") {
      ledger.observe(t, row(enemyDead ? [A, D, A, A] : undefined));
    }
    return scene;
  };

  // HUD counts a real enemy X, then the X-map confirms it.
  feed(0, "hud", true);
  feed(0.1, "hud", true);
  feed(0.2, "hud", true);
  assertEquals(ledger.state().teamKills, 1);
  feed(0.3, "map", true);
  feed(0.4, "map", true);
  assertEquals(gate.observe(0.5, false), "unknown");
  // The map-card flicker says every enemy is alive; those reads must not close
  // the death, and the next map snapshot (a different picture) must not reopen
  // it as a second kill.
  for (let i = 0; i < 5; i++) {
    assertEquals(feed(0.7 + i * 0.1, "hud", false), "unknown");
  }
  feed(1.4, "map", true, true);
  feed(1.5, "map", true, true);
  assertEquals(ledger.state().teamKills, 1);
  assertEquals(ledger.state().aliveEnemy, 3);
});

Deno.test("without the gate the same flicker double-counts the enemy death", () => {
  // Regression witness: this is what TeamLedger used to do before
  // MapSceneGate, and why the BV1jVCSzfENg replay gained an extra team kill at
  // 3:30 left in its first match when the X-map hid the top HUD.
  const ledger = new RosterLedger();
  holdHud(ledger, 0, 0.3, row([A, D, A, A]));
  assertEquals(ledger.state().teamKills, 1);
  ledger.observeMap(0.4, mapRead([false, true, false, false]));
  // Allied cards read at the HUD anchors: four "alive" icons close the death.
  holdHud(ledger, 0.7, 0.5, row());
  // The next map snapshot has a different picture, so it is new evidence and
  // the same X opens a second death.
  ledger.observeMap(1.4, mapRead([false, true, false, false], true));
  assertEquals(ledger.state().teamKills, 2);
});
