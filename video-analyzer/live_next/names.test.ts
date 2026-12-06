import { assertEquals } from "../../dev_deps.ts";
import { NameBook, nameSimilarity, normalizeName } from "./names.ts";

Deno.test("normalizeName folds kana and strips row noise", () => {
  assertEquals(normalizeName("ニイッヌをふがふかつ!"), "にいっぬをふがふかつ");
  assertEquals(normalizeName("すみだか！"), "すみだか");
});

Deno.test("one-glyph OCR errors stay in one identity", () => {
  const book = new NameBook();
  const first = book.observe("すみだか", 0.95, 10);
  const second = book.observe("すみだが", 0.9, 10.2);
  const third = book.observe("すみだけ", 0.85, 10.4);
  assertEquals(second.id, first.id);
  assertEquals(third.id, first.id);
});

Deno.test("unrelated names get separate identities", () => {
  const book = new NameBook();
  const a = book.observe("あおた", 0.9, 10);
  const b = book.observe("けんご", 0.9, 11);
  assertEquals(a.id === b.id, false);
});

Deno.test("longer names absorb trailing OCR noise", () => {
  const book = new NameBook();
  const a = book.observe("ごまあふら", 0.9, 10);
  const b = book.observe("ごまあふらへ", 0.85, 12);
  const c = book.observe("みがたけ-たのしU", 0.8, 14);
  const d = book.observe("みがたけーたのし", 0.8, 16);
  assertEquals(b.id, a.id);
  assertEquals(d.id, c.id);
});

Deno.test("LLM name is canonical and merges split identities", () => {
  const book = new NameBook();
  const a = book.observe("ましき", 0.9, 10);
  const b = book.observe("まいき", 0.9, 11);
  assertEquals(a.id === b.id, false);
  const resolved = book.applyLlm(b.id, "ましき", "真心");
  assertEquals(resolved?.id, a.id);
  assertEquals(book.get(a.id)?.name, "ましき");
  assertEquals(book.get(a.id)?.meaning, "真心");
  assertEquals(book.get(b.id), null);
});

Deno.test("similarity is symmetric and bounded", () => {
  assertEquals(nameSimilarity("あおた", "あおた"), 1);
  assertEquals(
    Math.round(nameSimilarity("けんご", "けんさ") * 100) / 100,
    Math.round(nameSimilarity("けんさ", "けんご") * 100) / 100,
  );
});

Deno.test("LLM apply merges dakuten variants and exposes knownNames", () => {
  const book = new NameBook();
  const a = book.observe("おあ", 0.9, 10);
  book.applyLlm(a.id, "おあげ", "油豆腐");
  assertEquals(book.knownNames(), ["おあげ"]);
  const b = book.observe("お", 0.85, 50);
  const merged = book.applyLlm(b.id, "おあけ", "小开");
  assertEquals(merged?.id, a.id);
  assertEquals(merged?.name, "おあげ");
  assertEquals(merged?.merged, [b.id]);
});

Deno.test("shared clan suffix does not merge different players", () => {
  // Real m1129 row: two opponents sharing the `*AyKr` suffix scored 0.667.
  const book = new NameBook();
  const ayase = book.observe("アヤセ*AyKr", 0.9, 10);
  const karara = book.observe("カララ*AyKr", 0.9, 12);
  assertEquals(karara.id === ayase.id, false);
});

Deno.test("shared bracket prefix does not merge different players", () => {
  const book = new NameBook();
  const alice = book.observe("[CLAN]alice", 0.9, 10);
  const bob = book.observe("[CLAN]bob", 0.9, 12);
  assertEquals(bob.id === alice.id, false);
});

Deno.test("a one-glyph kana typo still merges under the shared suffix", () => {
  const book = new NameBook();
  const first = book.observe("アヤセ*AyKr", 0.9, 10);
  const typo = book.observe("アヤせ*AyKr", 0.9, 12);
  assertEquals(typo.id, first.id);
  assertEquals(typo.isNew, false);
});
