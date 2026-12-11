import { assertEquals } from "../../dev_deps.ts";
import { EnemyDeathGate } from "./enemy_death_gate.ts";

const ALIVE = [true, true, true, true];

Deno.test("gate: one enemy death + one kill leaves no assist", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(10, ALIVE);
  const opened = gate.updateSlots(10.2, [false, true, true, true]);
  assertEquals(opened.length, 1);
  assertEquals(gate.consumeKill(10.4)?.slot, 0);
  // The death is used up, so a marker around it has nothing to explain it.
  assertEquals(gate.consumeAssist(10.1, 10.5), null);
});

Deno.test("gate: two deaths back one kill and one assist", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(20, ALIVE);
  gate.updateSlots(20.2, [false, false, true, true]);
  const kill = gate.consumeKill(20.3);
  assertEquals(kill?.slot, 0);
  const assist = gate.consumeAssist(20.4, 21.0);
  assertEquals(assist?.slot, 1);
  // One death can only be spent once.
  assertEquals(gate.consumeAssist(20.4, 21.0), null);
});

Deno.test("gate: a marker with no enemy death is rejected", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(30, ALIVE);
  gate.updateSlots(30.2, ALIVE);
  assertEquals(gate.consumeAssist(30.3, 30.9), null);
});

Deno.test("gate: pairing is bounded by ±1.5 s", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(40, ALIVE);
  gate.updateSlots(40.2, [false, true, true, true]);
  // 40.2 vs episode start 41.9 -> 1.7 s away, outside the window.
  assertEquals(gate.consumeAssist(41.9, 42.3), null);
  // 40.2 vs episode [39.0, 39.3] -> 0.9 s away, inside the window.
  assertEquals(gate.consumeAssist(39.0, 39.3) !== null, true);
});

Deno.test("gate: a kill outside its window does not consume", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(50, ALIVE);
  gate.updateSlots(50.2, [false, true, true, true]);
  assertEquals(gate.consumeKill(52.0), null);
  assertEquals(gate.consumeAssist(50.3, 50.6)?.slot, 0);
});

Deno.test("gate: a one-frame flicker is retracted", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(60, ALIVE);
  gate.updateSlots(60.2, [false, true, true, true]);
  gate.updateSlots(60.4, ALIVE);
  assertEquals(gate.recent(60.4).length, 0);
  assertEquals(gate.consumeAssist(60.3, 60.5), null);
});

Deno.test("gate: a death already consumed by a kill is not retracted", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(70, ALIVE);
  gate.updateSlots(70.2, [false, true, true, true]);
  assertEquals(gate.consumeKill(70.3)?.slot, 0);
  // Slot flickers back inside the debounce window, but the death was spent.
  gate.updateSlots(70.4, ALIVE);
  assertEquals(gate.recent(70.4).length, 1);
});

Deno.test("gate: a battle that starts with an enemy down emits nothing", () => {
  const gate = new EnemyDeathGate();
  const opened = gate.updateSlots(80, [false, true, true, true]);
  assertEquals(opened.length, 0);
  assertEquals(gate.recent(80).length, 0);
});

Deno.test("gate: map pause keeps deaths but they still age out", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(90, ALIVE);
  gate.updateSlots(90.2, [false, true, true, true]);
  // No HUD readings while the map is open; the death stays in the window and
  // can still pair with a kill reported after the map closes.
  assertEquals(gate.consumeKill(91.0)?.slot, 0);
  // A fresh death ages out of the 6 s retention window.
  gate.updateSlots(100, ALIVE);
  gate.updateSlots(100.2, [false, true, true, true]);
  assertEquals(gate.recent(107).length, 0);
});

Deno.test("gate: the aggregate count fallback opens deaths on a drop", () => {
  const gate = new EnemyDeathGate();
  gate.updateCount(110, 4);
  assertEquals(gate.updateCount(110.2, 4).length, 0);
  assertEquals(gate.updateCount(110.4, 3).length, 1);
  assertEquals(gate.consumeAssist(110.5, 111.0)?.slot, null);
  gate.updateCount(112, 3);
  assertEquals(gate.updateCount(112.2, 1).length, 2);
});

Deno.test("gate: inactive until enemy data arrives", () => {
  const gate = new EnemyDeathGate();
  assertEquals(gate.active, false);
  gate.updateSlots(120, null);
  assertEquals(gate.active, false);
  gate.updateSlots(120.2, ALIVE);
  assertEquals(gate.active, true);
  gate.reset();
  assertEquals(gate.active, false);
});

Deno.test("gate: a flickering slot is retracted behind a later death", () => {
  const gate = new EnemyDeathGate();
  gate.updateSlots(130, ALIVE);
  // Slot 1 flickers dead, then slot 2 dies before slot 1 comes back: the
  // retraction must find slot 1's record instead of assuming the newest one.
  gate.updateSlots(130.2, [true, false, true, true]);
  gate.updateSlots(130.3, [true, false, false, true]);
  // Slot 1 recovers; slot 2 is still down, so only slot 1 is retracted.
  gate.updateSlots(130.4, [true, true, false, true]);
  const deaths = gate.recent(130.5);
  assertEquals(deaths.length, 1);
  assertEquals(deaths[0].slot, 2);
});
