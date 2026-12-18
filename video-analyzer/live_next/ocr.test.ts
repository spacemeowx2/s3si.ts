import { assertEquals } from "../../dev_deps.ts";
import {
  adaptivePad,
  Crop,
  ctcLogProb,
  detectUiLang,
  hasFeedCandidate,
  hasKillfeedCandidate,
  isCountedFeedRow,
  isPersonalDeath,
  KILLFEED_TEXT_LOCALIZED_X1,
  killfeedTextStart,
  marker,
  parseDeath,
  parseRespawn,
  parseTimer,
  parseUiLangOption,
  UiLanguageTracker,
  victimFromText,
} from "./ocr.ts";
import type { FeedCard } from "./feed_cards.ts";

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

Deno.test("hasFeedCandidate keeps the shell-less death-row fallback", () => {
  // Japanese personal deaths (`やられた!`) have a bright band but no dark
  // capsule, so the visual detector returns no card; the legacy gate must
  // still let that row through.
  const row = feedCrop((x, y) =>
    x >= 180 && x < 380 && y >= 100 && y < 128 ? [255, 255, 255] : [0, 0, 0]
  );
  assertEquals(hasFeedCandidate(row, []), true);
  assertEquals(hasFeedCandidate(feedCrop(() => [0, 0, 0]), []), false);

  const card: FeedCard = {
    x1: 0,
    y1: 0,
    x2: 1,
    y2: 1,
    iconX1: 0,
    iconX2: 0,
    textX1: 0,
    textX2: 1,
    yc: 0,
    fingerprint: { patch: new Float32Array(32 * 8) },
  };
  assertEquals(hasFeedCandidate(feedCrop(() => [0, 0, 0]), [card]), true);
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

Deno.test("death feed rows never open a death episode in any language", () => {
  // Personal deaths live in the centre DEATH box and RESPAWN countdown; a
  // bottom-feed `やられた!` is a teammate's 3D world-space "Ouch!" callout.
  assertEquals(
    isCountedFeedRow("death", "みかた が てき に やられた!", "ja"),
    false,
  );
  assertEquals(isCountedFeedRow("death", "やられた!", "ja"), false);
  assertEquals(isCountedFeedRow("death", "Splatted by X!", "en"), false);
  assertEquals(isCountedFeedRow("death", "被击倒", "zh-Hans"), false);
  // Kill/assist rows always count.
  assertEquals(isCountedFeedRow("kill", "击倒了X", "zh-Hans"), true);
  assertEquals(isCountedFeedRow("assist", "助攻", "zh-Hans"), true);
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

Deno.test("marker recognises the Japanese kill and death grammar", () => {
  assertEquals(marker("しかいちょうソリース を たおした!", "ja"), "kill");
  assertEquals(marker("くうん を たおした!", "ja"), "kill");
  assertEquals(marker("やられた!", "ja"), "death");
  assertEquals(marker("くうん に やられた!", "ja"), "death");
  assertEquals(marker("X のアシスト", "ja"), "assist");
  // OCR frequently drops the leading た of たおした.
  assertEquals(marker("さうをおした!", "ja"), "kill");
});

Deno.test("marker recognises the English kill and death grammar", () => {
  assertEquals(marker("Splatted むらさ~ず!", "en"), "kill");
  assertEquals(marker("Splatted by むらさ~ず!", "en"), "death");
  assertEquals(marker("Splattedby CustomHydraSplatling!", "en"), "death");
  assertEquals(marker("Assisted by X", "en"), "assist");
  // The old x=855 crop cut the leading S; the raw row is still a kill.
  assertEquals(marker("plattedし!", "en"), "kill");
});

Deno.test("marker keeps the Chinese kill grammar under a clipped verb", () => {
  // The dynamic feed-card ROI fixes the geometry, but the aliases stay as
  // insurance for degraded captures that still drop the leading 击.
  assertEquals(marker("击倒了Now or Never Seven!"), "kill");
  assertEquals(marker("到了NoworNeverSeven!"), "kill");
  assertEquals(marker("击倒了A！"), "kill");
  assertEquals(marker("击倒了！"), "kill");
  assertEquals(marker("击了！"), "kill");
  // Assist and death win over the kill prefix.
  assertEquals(marker("协助击倒了Now or Never Seven!"), "assist");
  assertEquals(marker("被评审击倒了"), "death");
  assertEquals(marker("阵亡！"), "death");
  // Objective broadcasts and map labels are not kills.
  assertEquals(marker("我方确保了真格区域!"), null);
  assertEquals(marker("敌方停止了敌方的计数!"), null);
  assertEquals(marker("开始地点"), null);
});

Deno.test("victimFromText keeps a long Latin name whose verb was clipped", () => {
  assertEquals(
    victimFromText("到了NoworNeverSeven!", null),
    "NoworNeverSeven",
  );
  assertEquals(victimFromText("击倒了A！", null), "A");
  // A card with no readable name must not invent one.
  assertEquals(victimFromText("击倒了！", null), null);
});

Deno.test("victimFromText extracts Japanese names before the verb", () => {
  assertEquals(
    victimFromText("しかいちょうソリース を たおした!", null, "ja"),
    "しかいちょうソリース",
  );
  assertEquals(victimFromText("くうん に やられた!", null, "ja"), "くうん");
  assertEquals(victimFromText("やられた!", null, "ja"), null);
  // Noisy OCR still yields the best-effort name; the row remains a kill.
  assertEquals(victimFromText("さうをおした!", null, "ja"), "さう");
  assertEquals(
    victimFromText("くうん を たおした!", ["くうん", "けんご"], "ja"),
    "くうん",
  );
});

Deno.test("victimFromText extracts English names after Splatted", () => {
  assertEquals(victimFromText("Splatted むらさ~ず!", null, "en"), "むらさ~ず");
  assertEquals(victimFromText("Splatted by X!", null, "en"), "X");
  assertEquals(
    victimFromText("Splattedbythe Rainmaker!", null, "en"),
    "the Rainmaker",
  );
  assertEquals(victimFromText("plattedし!", null, "en"), "し");
  assertEquals(victimFromText("Splatted", null, "en"), null);
});

Deno.test("victimFromText preserves single-character victim names", () => {
  // Chinese kill row with and without the optional space/punctuation.
  assertEquals(victimFromText("击倒了 ん!", null), "ん");
  assertEquals(victimFromText("击倒了ん!", null), "ん");
  assertEquals(victimFromText("击倒了 あ！", null), "あ");
  assertEquals(victimFromText("击倒了X!", null), "X");
  assertEquals(victimFromText("击倒了 ん!", ["ん", "さとう"]), "ん");
  // Japanese kill/death rows, including the dropped-particle variant.
  assertEquals(victimFromText("ん を たおした!", null, "ja"), "ん");
  assertEquals(victimFromText("んをたおした!", null, "ja"), "ん");
  assertEquals(victimFromText("ん を おした!", null, "ja"), "ん");
  assertEquals(victimFromText("ん に やられた!", null, "ja"), "ん");
  // English kill/death rows.
  assertEquals(victimFromText("Splatted ん!", null, "en"), "ん");
  assertEquals(victimFromText("Splatted X!", null, "en"), "X");
  assertEquals(marker("击倒了 ん!"), "kill");
  assertEquals(marker("ん を たおした!", "ja"), "kill");
  assertEquals(marker("Splatted ん!", "en"), "kill");
});

Deno.test("parseDeath handles Japanese death banners and rejects teammate Ouch! callouts", () => {
  // Real Splatoon 3 Japanese death cards carry `<weapon> で` above `やられた!`.
  const weapon = parseDeath(
    ["ホットブラスターカスタム で", "やられた!"],
    0.9,
    "ja",
  );
  assertEquals(weapon.kind, "player");
  assertEquals(weapon.value, "ホットブラスターカスタム");
  assertEquals(weapon.rejected, false);
  // OCR sometimes drops `で` on the weapon line while keeping the weapon name.
  const noParticle = parseDeath(["ホットスム", "やられた!"], 0.9, "ja");
  assertEquals(noParticle.kind, "player");
  assertEquals(noParticle.value, null);
  assertEquals(noParticle.rejected, false);
  const named = parseDeath(["くうん に やられた!"], 0.9, "ja");
  assertEquals(named.kind, "player");
  assertEquals(named.value, "くうん");
  assertEquals(
    parseDeath(["くうん に", "やられた!"], 0.9, "ja").value,
    "くうん",
  );
  // Bare `やられた!` (or 1-char background noise + `やられた!`) in the centre
  // crop is a teammate's 3D world-space "Ouch!" callout, not a death card.
  assertEquals(parseDeath(["やられた!"], 0.9, "ja").kind, "unknown");
  assertEquals(parseDeath(["上", "やられた!"], 0.9, "ja").kind, "unknown");
  assertEquals(parseDeath([], 0.9, "ja").rejected, true);
});

Deno.test("parseRespawn handles Chinese, Japanese, and English countdowns", () => {
  assertEquals(parseRespawn("离复活还剩03秒", 0.95).seconds, 3);
  assertEquals(parseRespawn("距離復活還剩05秒", 0.95).seconds, 5);
  assertEquals(parseRespawn("復活まであと04秒", 0.95).seconds, 4);
  assertEquals(parseRespawn("復活まあと03秒", 0.94).seconds, 3);
  assertEquals(parseRespawn("復活まてあと02秒", 0.9).seconds, 2);
  assertEquals(parseRespawn("Respawning in 3", 0.92).seconds, 3);
  assertEquals(parseRespawn("Respawning in 04", 0.92).seconds, 4);
  assertEquals(parseRespawn("not a timer", 0.9).rejected, true);
});

Deno.test("parseDeath handles English death banners", () => {
  const reading = parseDeath(["Splatted by X!"], 0.9, "en");
  assertEquals(reading.kind, "player");
  assertEquals(reading.value, "X");
  assertEquals(reading.rejected, false);
  // Real PP-OCRv5 drops spaces: Splatted by Custom Hydra Splatling!
  const noSpace = parseDeath(
    ["福卡光 Splattedby CustomHydraSplatling!"],
    0.9,
    "en",
  );
  assertEquals(noSpace.kind, "player");
  assertEquals(noSpace.value, "CustomHydraSplatling");
  assertEquals(
    parseDeath(["Splattedbythe Rainmaker!"], 0.9, "en").value,
    "the Rainmaker",
  );
  // The first wrapped line is already enough; do not wait for the weapon line.
  const firstLine = parseDeath(["Splatted by"], 0.9, "en");
  assertEquals(firstLine.kind, "player");
  assertEquals(firstLine.value, null);
  assertEquals(firstLine.rejected, false);
  assertEquals(parseDeath(["Splatted by", "X!"], 0.9, "en").value, "X");
  assertEquals(parseDeath([], 0.9, "en").rejected, true);
});

Deno.test("parseDeath keeps traditional Chinese banners working", () => {
  const cause = parseDeath(["因墨水而陣亡"], 0.9, "zh-Hant");
  assertEquals(cause.kind, "cause");
  assertEquals(cause.value, "墨水");
  const player = parseDeath(["被玩家A擊倒"], 0.9, "zh-Hant");
  assertEquals(player.kind, "player");
  assertEquals(player.value, "玩家A");
});

Deno.test("detectUiLang votes only on verbs, not victim names", () => {
  assertEquals(detectUiLang("しかいちょうソリース を たおした!"), "ja");
  assertEquals(detectUiLang("Splatted むらさ~ず!"), "en");
  assertEquals(detectUiLang("Splatted by むらさ~ず!"), "en");
  assertEquals(detectUiLang("Splattedby CustomHydraSplatling!"), "en");
  assertEquals(detectUiLang("击倒了すみだか"), "zh-Hans");
  assertEquals(detectUiLang("擊倒了すみだか"), "zh-Hant");
  assertEquals(detectUiLang("すみだか"), null);
});

Deno.test("parseUiLangOption defaults to zh-Hans and accepts auto", () => {
  assertEquals(parseUiLangOption(undefined), "zh-Hans");
  assertEquals(parseUiLangOption(""), "zh-Hans");
  assertEquals(parseUiLangOption("zh-hans"), "zh-Hans");
  assertEquals(parseUiLangOption("zh-Hant"), "zh-Hant");
  assertEquals(parseUiLangOption("ja"), "ja");
  assertEquals(parseUiLangOption("en-US"), "en");
  assertEquals(parseUiLangOption("auto"), "auto");
  let threw = false;
  try {
    parseUiLangOption("fr");
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test("UiLanguageTracker locks the first auto-detected language", () => {
  const auto = new UiLanguageTracker("auto");
  assertEquals(auto.resolved, "zh-Hans");
  assertEquals(auto.detected, null);
  assertEquals(auto.observe("Splatted むらさ~ず!"), "en");
  assertEquals(auto.detected, "en");
  // A noisy later row must not flip the language.
  assertEquals(auto.observe("击倒了すみだか"), "en");

  const fixed = new UiLanguageTracker("zh-Hans");
  assertEquals(fixed.observe("Splatted X!"), "zh-Hans");
});

Deno.test("isPersonalDeath rejects teammate death rows", () => {
  assertEquals(isPersonalDeath("やられた!", "ja"), true);
  assertEquals(isPersonalDeath("くうん に やられた!", "ja"), true);
  assertEquals(isPersonalDeath("A が B に やられた!", "ja"), false);
  assertEquals(isPersonalDeath("Splatted by X!", "en"), true);
  assertEquals(isPersonalDeath("Splattedby X!", "en"), true);
  assertEquals(isPersonalDeath("Y was splatted by X!", "en"), false);
  assertEquals(isPersonalDeath("Splatted X!", "en"), false);
  assertEquals(isPersonalDeath("被玩家A击倒", "zh-Hans"), false);
});

Deno.test("killfeedTextStart keeps the localized first glyph", () => {
  // Chinese keeps the measured 855 px column (169 px inside KILLFEED).
  assertEquals(killfeedTextStart("zh-Hans"), 169);
  assertEquals(killfeedTextStart("zh-Hant"), 169);
  // Real English cards start at x≈816 (130 inside the crop); 800/114 must
  // leave the whole `Splatted` word visible.
  assertEquals(KILLFEED_TEXT_LOCALIZED_X1, 114);
  assertEquals(killfeedTextStart("en"), 114);
  assertEquals(killfeedTextStart("ja"), 114);
  assertEquals(killfeedTextStart("en") <= 130, true);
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
