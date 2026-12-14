/**
 * The playfield clock: freeze, resume, monotonicity and the single sanctioned
 * mapping back to the analyzer clock.
 */
import { assertEquals } from "../../dev_deps.ts";
import { playfieldSec, wallSec } from "./domain_types.ts";
import {
  PLAYFIELD_PAUSE_RETAIN_SECONDS,
  PlayfieldClock,
} from "./playfield_clock.ts";

Deno.test("clock: without a pause it is the analyzer clock", () => {
  const clock = new PlayfieldClock();
  assertEquals(clock.at(wallSec(5)), 5);
  assertEquals(clock.at(wallSec(7.5)), 7.5);
  assertEquals(clock.pausedSeconds(), 0);
  assertEquals(clock.toWall(playfieldSec(7.5)), 7.5);
});

Deno.test("clock: a pause freezes time and resume skips the hidden interval", () => {
  const clock = new PlayfieldClock();
  assertEquals(clock.at(wallSec(5)), 5);
  clock.pause(wallSec(5));
  assertEquals(clock.paused, true);
  // Every frame while the map is open reads the same instant.
  assertEquals(clock.at(wallSec(6)), 5);
  assertEquals(clock.at(wallSec(9)), 5);
  clock.resume(wallSec(9));
  assertEquals(clock.paused, false);
  assertEquals(clock.pausedSeconds(), 4);
  assertEquals(clock.at(wallSec(9.5)), 5.5);
});

Deno.test("clock: the inverse map keeps a badge at its own analyzer instant", () => {
  const clock = new PlayfieldClock();
  clock.at(wallSec(5));
  clock.pause(wallSec(5.2));
  clock.resume(wallSec(9.2));
  clock.at(wallSec(9.4));
  // 4 s of wall time were hidden; playfield 5.2 is still wall 5.2.
  assertEquals(Math.round(clock.toWall(playfieldSec(5.2)) * 10) / 10, 5.2);
  // Playfield 6.0 happened after the pause: wall 10.0.
  assertEquals(clock.toWall(playfieldSec(6)), 10);
  // Two pauses accumulate.  The second one starts at playfield 6.0, i.e. wall
  // 10.0 — the instant the playfield was hidden again — so that exact instant
  // maps to the pause start and anything after it lands past both pauses.
  clock.pause(wallSec(10));
  clock.resume(wallSec(11));
  assertEquals(Math.round(clock.pausedSeconds()), 5);
  assertEquals(clock.toWall(playfieldSec(5)), 5);
  assertEquals(clock.toWall(playfieldSec(6)), 10);
  assertEquals(Math.round(clock.toWall(playfieldSec(6.1)) * 10) / 10, 11.1);
});

Deno.test("clock: toPlayfield maps an instant inside a pause to its start", () => {
  const clock = new PlayfieldClock();
  clock.at(wallSec(5));
  clock.pause(wallSec(5.2));
  assertEquals(clock.toPlayfield(wallSec(6)), 5.2);
  assertEquals(clock.toPlayfield(wallSec(5.1)), 5.1);
  clock.resume(wallSec(10));
  assertEquals(clock.toPlayfield(wallSec(9)), 5.2);
  assertEquals(clock.toPlayfield(wallSec(10.5)), 5.7);
});

Deno.test("clock: time never runs backwards on a reconnect or a seek", () => {
  const clock = new PlayfieldClock();
  clock.at(wallSec(10));
  assertEquals(clock.at(wallSec(3)), 10);
  // `pause(11)` itself advances to playfield 11, and the stale `at(4)` after
  // it must not undo that.
  clock.pause(wallSec(11));
  clock.resume(wallSec(12));
  assertEquals(clock.at(wallSec(4)), 11);
});

Deno.test("clock: prune keeps the accumulated offset after the retain window", () => {
  const clock = new PlayfieldClock();
  clock.at(wallSec(0));
  clock.pause(wallSec(0.5));
  clock.resume(wallSec(2.5));
  clock.at(wallSec(2.5));
  // Jump far past the retain window so the pause is folded into the total.
  const later = 3 + PLAYFIELD_PAUSE_RETAIN_SECONDS;
  clock.at(wallSec(later));
  assertEquals(clock.pausedSeconds(), 2);
  clock.pause(wallSec(later));
  clock.resume(wallSec(later + 1));
  assertEquals(clock.pausedSeconds(), 3);
});

Deno.test("clock: reset starts a new battle at zero", () => {
  const clock = new PlayfieldClock();
  clock.at(wallSec(30));
  clock.pause(wallSec(31));
  clock.reset();
  assertEquals(clock.paused, false);
  assertEquals(clock.now, 0);
  assertEquals(clock.at(wallSec(40)), 40);
  assertEquals(clock.pausedSeconds(), 0);
});
