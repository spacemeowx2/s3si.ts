/**
 * Stable, HMM-independent live feed invariants.
 *
 * The temporal state machine is being replaced by PR #148, so its session,
 * death and feed-card lifecycle tests belong there once the new implementation
 * lands.  This file only pins public OCR/text contracts that both the old and
 * new decoders must keep: the feed marker grammar, victim extraction and
 * personal-death rows.  In particular, assist must never be hard-filtered or
 * reclassified as a kill.
 */

import { assertEquals } from "../../dev_deps.ts";
import { isPersonalDeath, marker, type UiLang, victimFromText } from "./ocr.ts";

Deno.test("feed marker keeps kill and assist distinct in every UI language", () => {
  const cases: Array<[UiLang, string, string]> = [
    ["zh-Hans", "击倒了Now or Never Seven!", "kill"],
    ["zh-Hans", "协助击倒了Now or Never Seven!", "assist"],
    ["zh-Hant", "擊倒了みかたげーたのしい!", "kill"],
    ["zh-Hant", "助攻", "assist"],
    ["ja", "くうん を たおした!", "kill"],
    ["ja", "X のアシスト", "assist"],
    ["en", "Splatted むらさ~ず!", "kill"],
    ["en", "Assisted by X", "assist"],
  ];
  for (const [lang, text, expected] of cases) {
    assertEquals(marker(text, lang), expected, `${lang}: ${text}`);
  }
});

Deno.test("assist rows are never reported as a kill or a death", () => {
  assertEquals(marker("协助击倒了X", "zh-Hans"), "assist");
  assertEquals(marker("Assisted by X", "en"), "assist");
  assertEquals(marker("X のアシスト", "ja"), "assist");
});

Deno.test("victim extraction keeps the full name after the verb", () => {
  assertEquals(
    victimFromText("击倒了Now or Never Seven!", null, "zh-Hans"),
    "Now or Never Seven",
  );
  assertEquals(
    victimFromText("Splatted むらさ~ず!", null, "en"),
    "むらさ~ず",
  );
  assertEquals(
    victimFromText("くうん を たおした!", null, "ja"),
    "くうん",
  );
});

Deno.test("personal death evidence excludes teammate death rows", () => {
  assertEquals(
    isPersonalDeath("Splatted by CustomHydraSplatling!", "en"),
    true,
  );
  assertEquals(isPersonalDeath("やられた!", "ja"), true);
  assertEquals(isPersonalDeath("みかた が てき に やられた!", "ja"), false);
});
