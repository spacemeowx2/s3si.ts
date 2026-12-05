import { assertEquals } from "../../dev_deps.ts";
import { cleanMeaning, cleanName, parseReading } from "./llm-name.ts";

Deno.test("cleanName: strips quotes, prefix and bang", () => {
  assertEquals(cleanName("击倒了 あずみ！"), "あずみ");
  assertEquals(cleanName("```\nユズ\n```"), "ユズ");
  assertEquals(cleanName("「ま(óωò*)na」"), "ま(óωò*)na");
  assertEquals(cleanName(""), null);
});

Deno.test("cleanName: rejects player UI labels", () => {
  assertEquals(cleanName("全屏显示"), null);
  assertEquals(cleanName("相册"), null);
  assertEquals(cleanName("返回"), null);
  assertEquals(cleanName("从新到旧 | 全部 (155)"), null);
});

Deno.test("parseReading: JSON name and meaning", () => {
  assertEquals(
    parseReading('{"name":"ユズ","meaning":"柚子"}'),
    { name: "ユズ", meaning: "柚子" },
  );
  assertEquals(
    parseReading('```json\n{"name":"あずみ","meaning":"日本女性名"}\n```'),
    { name: "あずみ", meaning: "日本女性名" },
  );
});

Deno.test("parseReading: parenthesised fallback", () => {
  assertEquals(
    parseReading("ユズ（柚子）"),
    { name: "ユズ", meaning: "柚子" },
  );
  assertEquals(parseReading("ユズ"), { name: "ユズ", meaning: null });
});

Deno.test("cleanMeaning: keeps the translation readable", () => {
  assertEquals(cleanMeaning("「柚子」"), "柚子");
  assertEquals(
    cleanMeaning("柚子（Yuzu，常用昵称）"),
    "柚子，Yuzu，常用昵称",
  );
  assertEquals(cleanMeaning(""), null);
});
