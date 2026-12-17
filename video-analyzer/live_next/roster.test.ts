import { assertEquals } from "../../dev_deps.ts";
import {
  applyTightVeto,
  type MapRosterRead,
  type Probs2,
  type Probs3,
  type RosterEvent,
  RosterLedger,
  type RosterState,
} from "./roster.ts";

/**
 * Soft reads used by the tests. A clear icon is 0.99; a covered window is
 * 0.99 on the model's own covered class. The ledger is probabilistic, so the
 * tests check state transitions, not timer durations.
 */
const A: Probs3 = { alive: 0.999, dead: 1e-9, covered: 0.001 };
const D: Probs3 = { alive: 1e-9, dead: 0.999, covered: 0.001 };
const C: Probs3 = { alive: 1e-9, dead: 1e-9, covered: 0.999 };
const AMBIGUOUS_DEAD: Probs3 = { alive: 0.6, dead: 0.39, covered: 0.01 };
const JUNK_ALIVE: Probs3 = { alive: 0.71, dead: 0.01, covered: 0.28 };
/** A map-fade window the model cannot really see, but scores as a clear icon. */
const JUNK_CONFIDENT_ALIVE: Probs3 = { alive: 1, dead: 0, covered: 0 };

function row(
  self: Probs3[] = [A, A, A, A],
  enemy: Probs3[] = [A, A, A, A],
): Probs3[] {
  return [...self, ...enemy];
}

function mapRead(
  selfDead: boolean,
  allies: boolean[],
  enemies: boolean[],
): MapRosterRead {
  const plate = (dead: boolean): Probs2 =>
    dead ? { alive: 1e-9, dead: 0.999 } : { alive: 0.999, dead: 1e-9 };
  const rowP = plate;
  const badges = [plate(selfDead), ...allies.map(plate)];
  const rows = enemies.map(rowP);
  return {
    selfDead,
    deadSelf: badges.filter((b) => b.dead > b.alive).length,
    deadEnemy: enemies.filter(Boolean).length,
    enemyRows: enemies,
    badges,
    rows,
  };
}

/** Feed a row at 10 fps for `seconds`, collecting every event. */
function hold(
  ledger: RosterLedger,
  start: number,
  seconds: number,
  reads: Probs3[],
): { state: RosterState; events: RosterEvent[] } {
  const events: RosterEvent[] = [];
  let last = ledger.observe(start, reads);
  events.push(...last.events);
  for (let i = 1; i <= Math.round(seconds * 10); i++) {
    last = ledger.observe(start + i / 10, reads);
    events.push(...last.events);
  }
  return { state: last.state, events };
}

/** Feed a hidden/covored row at 10 fps. */
function holdCovered(
  ledger: RosterLedger,
  start: number,
  seconds: number,
): void {
  const reads = row([C, C, C, C], [C, C, C, C]);
  ledger.observe(start, reads);
  for (let i = 1; i <= Math.round(seconds * 10); i++) {
    ledger.observe(start + i / 10, reads);
  }
}

Deno.test("roster counts one death when an X stays up", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const result = hold(ledger, 0.3, 0.6, row([D, A, A, A]));
  assertEquals(result.state.personalDeaths, 1);
  assertEquals(result.state.teamDeaths, 1);
  assertEquals(result.events.length, 1);
  assertEquals(result.events[0].personal, true);
  assertEquals(result.events[0].t, 0.3);
});

Deno.test("one clear X frame counts on that frame", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const result = ledger.observe(0.4, row([D, A, A, A]));
  assertEquals(result.state.personalDeaths, 1);
  assertEquals(result.events.length, 1);
  assertEquals(result.events[0].t, 0.4);
});

Deno.test("one ambiguous X frame does not count", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.1, row([AMBIGUOUS_DEAD, A, A, A]));
  hold(ledger, 0.4, 0.5, row());
  assertEquals(ledger.state().personalDeaths, 0);
});

Deno.test("covered frames keep a dead episode", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.4, row([D, A, A, A]));
  holdCovered(ledger, 0.7, 2.0);
  assertEquals(ledger.state().personalDeaths, 1);
  assertEquals(ledger.state().teamDeaths, 1);
  assertEquals(ledger.state().aliveSelf, 3);
});

Deno.test("a death counts with one covered teammate icon", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row([D, C, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  assertEquals(ledger.state().teamDeaths, 1);
});

Deno.test("respawn closes the episode and the next X counts", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  hold(ledger, 0.8, 2.2, row());
  assertEquals(ledger.state().aliveSelf, 4);
  hold(ledger, 3.0, 0.5, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 2);
});

Deno.test("a re-death inside the physical minimum is not counted", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.2, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  // A Tacticooler respawn still has to land, get hit and be read again. A
  // second X 1 s after the first is the same episode (old code counted it).
  hold(ledger, 0.5, 0.6, row());
  hold(ledger, 1.1, 0.2, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  // After a real respawn and the 2 s floor, the next death counts.
  hold(ledger, 1.5, 0.8, row());
  assertEquals(ledger.state().aliveSelf, 4);
  hold(ledger, 3.0, 0.5, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 2);
});

Deno.test("a junk alive frame on the map fade does not free a death", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.4, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  hold(ledger, 0.7, 0.1, row([JUNK_ALIVE, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  assertEquals(ledger.state().aliveSelf, 3);
});

Deno.test("one confident junk alive frame cannot free a long death", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 6, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  // A softmax can return an exact 0/1 on an out-of-distribution window. The
  // measured confusion floor makes one such frame worth at most -4.02, less
  // than the dead equilibrium, so it cannot by itself close the episode.
  ledger.observe(6.4, row([JUNK_CONFIDENT_ALIVE, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  assertEquals(ledger.state().aliveSelf, 3);
});

Deno.test("an enemy X counts as a team kill", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row(undefined, [A, A, D, A]));
  assertEquals(ledger.state().teamKills, 1);
  assertEquals(ledger.state().teamDeaths, 0);
  assertEquals(ledger.state().aliveEnemy, 3);
});

Deno.test("the map self badge counts the player's death", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const result = ledger.observeMap(
    0.4,
    mapRead(true, [false, false, false], [false, false, false, false]),
  );
  assertEquals(result.state.personalDeaths, 1);
  assertEquals(result.state.teamDeaths, 1);
  assertEquals(result.state.aliveSelf, 3);
});

Deno.test("the map count fills an ally death the HUD missed", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const result = ledger.observeMap(
    0.4,
    mapRead(false, [true, false, false], [false, false, false, false]),
  );
  assertEquals(result.state.teamDeaths, 1);
  assertEquals(result.state.aliveSelf, 3);
  assertEquals(result.state.personalDeaths, 0);
  assertEquals(result.events.length, 1);
  assertEquals(result.events[0].team, "self");
  assertEquals(result.events[0].slot >= 1 && result.events[0].slot <= 3, true);
});

Deno.test("an ally respawn waits for the returning HUD row", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row([A, A, D, A]));
  assertEquals(ledger.state().teamDeaths, 1);
  // The ally cards are the ones a burned-in overlay can cover, and a covered
  // plate reads alive. The map count therefore only adds deaths: the respawn is
  // closed by the next observed HUD row, which is also the identity authority.
  const map = ledger.observeMap(
    0.8,
    mapRead(false, [false, false, false], [false, false, false, false]),
  );
  assertEquals(map.state.teamDeaths, 1);
  assertEquals(map.state.aliveSelf, 3);
  hold(ledger, 0.9, 0.9, row());
  assertEquals(ledger.state().teamDeaths, 1);
  assertEquals(ledger.state().aliveSelf, 4);
});

Deno.test("map enemy rows never move an enemy slot", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row(undefined, [D, A, A, A]));
  assertEquals(ledger.state().teamKills, 1);
  // The map reads e0 alive and e1 dead. Neither may move an enemy slot: the
  // X-map's sliding loadout panel is unreliable, and the top HUD alone owns the
  // enemy alive/dead state. A false "dead" row here must not open a phantom
  // kill, and a false "alive" row must not free the HUD's death.
  const result = ledger.observeMap(
    0.8,
    mapRead(false, [false, false, false], [false, true, false, false]),
  );
  assertEquals(result.state.teamKills, 1);
  assertEquals(result.state.aliveEnemy, 3);
  assertEquals(result.events.length, 0);
});

Deno.test("an X-map alive read cannot fabricate a second enemy death", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row(undefined, [D, A, A, A]));
  assertEquals(ledger.state().teamKills, 1);
  // The enemy stays down for seconds. While the X-map slides in, its panel
  // reads the still-dead e0 as "alive"; that must not free the death, or the
  // returning HUD would reopen the same X as a second team kill / extra assist.
  ledger.observeMap(
    5.0,
    mapRead(false, [false, false, false], [false, false, false, false]),
  );
  assertEquals(ledger.state().teamKills, 1);
  assertEquals(ledger.state().aliveEnemy, 3);
  // The HUD returns and still shows the X: no second death edge is counted.
  const resync = ledger.observe(5.1, row(undefined, [D, A, A, A]));
  assertEquals(resync.events.length, 0);
  assertEquals(ledger.state().teamKills, 1);
  assertEquals(ledger.state().aliveEnemy, 3);
});

Deno.test("a static map snapshot is one observation", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const read = mapRead(
    true,
    [true, false, false],
    [true, false, false, false],
  );
  const first = ledger.observeMap(0.4, read);
  assertEquals(first.state.teamDeaths, 2);
  for (let i = 1; i <= 20; i++) {
    const again = ledger.observeMap(0.4 + i / 10, read);
    assertEquals(again.events.length, 0);
  }
  assertEquals(ledger.state().teamDeaths, 2);
});

Deno.test("a stale map snapshot is not re-counted after a respawn", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const map = mapRead(
    true,
    [false, false, false],
    [false, false, false, false],
  );
  ledger.observeMap(0.4, map);
  assertEquals(ledger.state().personalDeaths, 1);
  // The player respawns while the map stays open; the top HUD sees the alive
  // icon as the map fades.
  hold(ledger, 0.5, 0.9, row());
  assertEquals(ledger.state().aliveSelf, 4);
  // The map is a still image and still shows the old X. A slightly different
  // soft read of the same state must not open a second death.
  map.badges![0] = { alive: 0.02, dead: 0.98 };
  const again = ledger.observeMap(1.4, map);
  assertEquals(again.events.length, 0);
  assertEquals(ledger.state().personalDeaths, 1);
});

Deno.test("the map alive self badge does not close a death", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.4, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  // A chart over the badge dims the X; the map must not free the slot and let
  // the returning HUD count the same death again.
  const result = ledger.observeMap(
    0.7,
    mapRead(false, [false, false, false], [false, false, false, false]),
  );
  assertEquals(result.state.personalDeaths, 1);
  assertEquals(result.state.playerDown, true);
  hold(ledger, 0.8, 0.9, row());
  assertEquals(ledger.state().aliveSelf, 4);
  assertEquals(ledger.state().personalDeaths, 1);
});

Deno.test("the first HUD row after a map is a normal observation", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const map = ledger.observeMap(
    0.4,
    mapRead(true, [true, false, false], [false, false, false, false]),
  );
  assertEquals(map.state.teamDeaths, 2);
  // The HUD agrees with the map: no new death.
  hold(ledger, 0.5, 0.5, row([D, A, D, A]));
  assertEquals(ledger.state().teamDeaths, 2);
  assertEquals(ledger.state().aliveSelf, 2);
  // The next genuine death still counts.
  hold(ledger, 1.0, 0.5, row([D, A, D, D]));
  assertEquals(ledger.state().teamDeaths, 3);
});

Deno.test("post-map HUD opens the enemy X the map ignored", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  // The map reads e0 dead, but the enemy rows never touch the slots, so the
  // ledger still has all four enemies alive until the HUD returns.
  const map = ledger.observeMap(
    0.4,
    mapRead(false, [false, false, false], [true, false, false, false]),
  );
  assertEquals(map.state.teamKills, 0);
  assertEquals(map.state.aliveEnemy, 4);
  // The returning HUD opens the e0 death, then a second X on e1.
  hold(ledger, 0.5, 0.5, row(undefined, [D, A, A, A]));
  assertEquals(ledger.state().teamKills, 1);
  hold(ledger, 0.6, 0.5, row(undefined, [D, D, A, A]));
  assertEquals(ledger.state().teamKills, 2);
});

Deno.test("a long blind gap does not re-count the same X", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  holdCovered(ledger, 0.8, 10.0);
  // Still the same episode: no alive frame was observed in between.
  hold(ledger, 10.8, 0.5, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  assertEquals(ledger.state().aliveSelf, 3);
});

Deno.test("a respawn after a blind gap lets the next death count", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.5, row([D, A, A, A]));
  holdCovered(ledger, 0.8, 10.0);
  hold(ledger, 10.8, 0.5, row());
  assertEquals(ledger.state().aliveSelf, 4);
  hold(ledger, 11.4, 0.5, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 2);
});

Deno.test("playerDown follows the posterior and the HUD", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  const down = ledger.observe(0.4, row([D, A, A, A]));
  assertEquals(down.state.playerDown, true);
  assertEquals(down.state.personalDeaths, 1);
  assertEquals(ledger.observe(0.5, row()).state.playerDown, true);
  hold(ledger, 0.6, 0.9, row());
  assertEquals(ledger.state().playerDown, false);
});

Deno.test("a battle that starts with a dead slot counts it", () => {
  const ledger = new RosterLedger();
  const result = hold(ledger, 0, 0.5, row([D, D, A, A]));
  assertEquals(result.state.personalDeaths, 1);
  assertEquals(result.state.teamDeaths, 2);
  assertEquals(result.state.aliveSelf, 2);
});

Deno.test("a short confident alive run does not close a death", () => {
  const ledger = new RosterLedger();
  hold(ledger, 0, 0.3, row());
  hold(ledger, 0.3, 0.2, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
  // Four clear alive frames (0.4 s) close the old ledger and let the next X
  // count a second death. The re-arm clock needs 0.5 s, so this stays one.
  hold(ledger, 0.5, 0.4, row());
  hold(ledger, 0.9, 0.2, row([D, A, A, A]));
  assertEquals(ledger.state().personalDeaths, 1);
});

Deno.test("the tight view vetoes a closing alive that still sees an X", () => {
  const alive = { alive: 0.97, dead: 0.02, covered: 0.01 };
  assertEquals(applyTightVeto(alive, 0.62), {
    alive: 0,
    dead: 0,
    covered: 1,
  });
  // Both views agree on alive: a real respawn passes.
  assertEquals(applyTightVeto(alive, 0.08), alive);
  // Dead evidence stands even when the tight view also sees the X.
  assertEquals(applyTightVeto(D, 0.99), D);
  // An already covered window stays covered.
  assertEquals(applyTightVeto(C, 0.99), C);
});
