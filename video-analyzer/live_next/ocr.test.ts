import { assertEquals } from "../../dev_deps.ts";
import {
  adaptivePad,
  Crop,
  ctcLogProb,
  hasKillfeedCandidate,
  marker,
  parseDeath,
  parseRespawn,
  parseTimer,
  victimFromText,
} from "./ocr.ts";

function feedCrop(
  paint: (
    x: number,
    y: number,
  ) => [number, number, number],
): Crop {
  const width = 599;
  const height = 278;
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [b, g, r] = paint(x, y);
      const i = (y * width + x) * 3;
      data[i] = b;
      data[i + 1] = g;
      data[i + 2] = r;
    }
  }
  return new Crop(data, width, height);
}

Deno.test("hasKillfeedCandidate only accepts text bands in the row column", () => {
  // Bright band inside the kill-feed text column (x >= 855-686) is a row.
  const row = feedCrop((x, y) =>
    x >= 180 && x < 380 && y >= 100 && y < 128 ? [255, 255, 255] : [0, 0, 0]
  );
  assertEquals(hasKillfeedCandidate(row), true);
  // Bright ink inside the icon column only must not trigger PP-OCRv5.
  const icon = feedCrop((x, y) =>
    x >= 20 && x < 160 && y >= 100 && y < 128 ? [255, 255, 255] : [0, 0, 0]
  );
  assertEquals(hasKillfeedCandidate(icon), false);
  // A dark feed has no row at all.
  assertEquals(hasKillfeedCandidate(feedCrop(() => [0, 0, 0])), false);
});

Deno.test("adaptivePad picks the measured pad per text height", () => {
  // Death banner / kill-feed rows (~37-39 px) need 1 px.
  assertEquals(adaptivePad(38), 1);
  assertEquals(adaptivePad(44), 1);
  // Respawn countdown lines (~46-55 px) need 2 px.
  assertEquals(adaptivePad(45), 2);
  assertEquals(adaptivePad(48), 2);
  assertEquals(adaptivePad(55), 2);
  // Large judgement splash text (>= 56 px) needs 3 px.
  assertEquals(adaptivePad(56), 3);
  assertEquals(adaptivePad(60), 3);
});

Deno.test("marker recognises simplified and traditional kill markers", () => {
  assertEquals(marker("击倒了すみだか"), "kill");
  assertEquals(marker("擊倒了すみだか"), "kill");
  assertEquals(marker("擊倒すみだか"), "kill");
  assertEquals(marker("助攻"), "assist");
  assertEquals(marker("陣亡"), "death");
  assertEquals(marker("被擊倒"), "death");
  assertEquals(marker("hello"), null);
});

Deno.test("parseTimer reads M:SS and three-digit fragments", () => {
  assertEquals(parseTimer("3:45", 0.9).seconds, 225);
  assertEquals(parseTimer("0:05", 0.9).seconds, 5);
  assertEquals(parseTimer("345", 0.9).seconds, 225);
  assertEquals(parseTimer("3:45", 0.9).rejected, false);
});

Deno.test("parseTimer rejects a two-digit fragment instead of 5:09", () => {
  const reading = parseTimer("59", 0.9);
  assertEquals(reading.seconds, null);
  assertEquals(reading.rejected, true);
});

Deno.test("parseTimer rejects out-of-range minutes and seconds", () => {
  assertEquals(parseTimer("9:75", 0.9).rejected, true);
  assertEquals(parseTimer("0:60", 0.9).rejected, true);
  assertEquals(parseTimer("6:00", 0.9).rejected, true);
});

Deno.test("parseRespawn reads the countdown phrase and caps at 30", () => {
  assertEquals(parseRespawn("离复活还剩05秒", 0.9).seconds, 5);
  assertEquals(parseRespawn("还剩30秒", 0.9).seconds, 30);
  assertEquals(parseRespawn("离复活还剩45秒", 0.9).rejected, true);
  assertEquals(parseRespawn("没有倒计时", 0.9).rejected, true);
});

Deno.test("parseDeath extracts cause and player", () => {
  const cause = parseDeath(["因", "墨水", "而阵亡"], 0.9);
  assertEquals(cause.kind, "cause");
  assertEquals(cause.value, "墨水");
  const player = parseDeath(["被玩家A击倒"], 0.9);
  assertEquals(player.kind, "player");
  assertEquals(player.value, "玩家A");
  assertEquals(parseDeath([], 0.9).rejected, true);
});

Deno.test("victimFromText strips the verb and keeps a roster name", () => {
  assertEquals(victimFromText("击倒了すみだか!", null), "すみだか");
  assertEquals(
    victimFromText("击倒了すみだか!", ["すみだか", "けんご"]),
    "すみだか",
  );
  assertEquals(victimFromText("", null), null);
});

Deno.test("ctcLogProb stays finite for long, very low-probability sequences", () => {
  // T=70, L=15, every class 1e-6.  Computing exp() before adding underflows
  // the forward recursion to -Infinity; the stable log-add must stay finite.
  const time = 70;
  const classes = 20;
  const probs = {
    data: new Float32Array(time * classes).fill(1e-6),
    time,
    classes,
  };
  const labels = Array.from({ length: 15 }, (_, index) => index + 1);
  const total = ctcLogProb(probs, labels);
  assertEquals(Number.isFinite(total), true);
  assertEquals(total < 0, true);
  assertEquals(total < -800, true);
});
