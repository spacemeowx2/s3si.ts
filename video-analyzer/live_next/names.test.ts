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

Deno.test("clipped prolonged-sound reading folds into the full name", () => {
  // Real 4-enemy match: `うなぎチャハーン` was briefly OCR'd as `なーン`.
  // Stripping `ー` would shrink the clip to two glyphs; the shape keeps it.
  const book = new NameBook();
  const full = book.observe("うなぎチャハーン", 0.9, 10);
  const clip = book.observe("なーン", 0.88, 12);
  assertEquals(clip.id, full.id);
  assertEquals(clip.isNew, false);
  assertEquals(book.get(full.id)?.name, "うなぎチャハーン");
});

Deno.test("a clipped fragment arriving first is upgraded by the full reading", () => {
  const book = new NameBook();
  const clip = book.observe("なーン", 0.99, 10);
  const full = book.observe("うなぎチャハーン", 0.9, 12);
  assertEquals(full.id, clip.id);
  assertEquals(full.isNew, false);
  assertEquals(book.get(clip.id)?.name, "うなぎチャハーン");
});

Deno.test("real four-enemy roster with a split long name stays four identities", () => {
  const book = new NameBook();
  const one = book.observe("ん", 0.95, 10);
  const sato = book.observe("さとう", 0.95, 11);
  const kouta = book.observe("Kouta", 0.95, 12);
  const unagi = book.observe("うなぎチャハーン", 0.9, 13);
  const clip = book.observe("なーン", 0.87, 14);
  assertEquals(clip.id, unagi.id);
  assertEquals(clip.isNew, false);
  assertEquals(new Set([one.id, sato.id, kouta.id, unagi.id]).size, 4);
  assertEquals(book.get(one.id)?.name, "ん");
  assertEquals(book.get(sato.id)?.name, "さとう");
  assertEquals(book.get(kouta.id)?.name, "Kouta");
  assertEquals(book.get(unagi.id)?.name, "うなぎチャハーン");
});

Deno.test("one and two glyph names never merge into longer names", () => {
  for (
    const [short, long] of [
      ["あ", "あいう"],
      ["あい", "あいう"],
      ["さ", "さとう"],
      ["ん", "うなぎチャハーン"],
    ] as const
  ) {
    const shortFirst = new NameBook();
    const a = shortFirst.observe(short, 0.99, 10);
    const b = shortFirst.observe(long, 0.99, 12);
    assertEquals(b.id === a.id, false, `${short} -> ${long}`);

    const longFirst = new NameBook();
    const c = longFirst.observe(long, 0.99, 10);
    const d = longFirst.observe(short, 0.99, 12);
    assertEquals(d.id === c.id, false, `${long} -> ${short}`);
  }
});

Deno.test("a short contiguous prefix is not mistaken for a fragment", () => {
  // Distinct players `さとう` and `さとうざかな`; both are confident and three
  // glyphs is a plausible complete name even though it is a prefix.
  for (
    const order of [["さとう", "さとうざかな"], [
      "さとうざかな",
      "さとう",
    ]] as const
  ) {
    const book = new NameBook();
    const a = book.observe(order[0], 0.99, 10);
    const b = book.observe(order[1], 0.99, 12);
    assertEquals(b.id === a.id, false, `${order[0]} vs ${order[1]}`);
  }
});

Deno.test("clan-tagged players never fragment-merge on a tag or short core", () => {
  const ayase = new NameBook();
  const a = ayase.observe("アヤセ*AyKr", 0.99, 10);
  const b = ayase.observe("カララ*AyKr", 0.99, 12);
  assertEquals(b.id === a.id, false);

  const ra = new NameBook();
  const c = ra.observe("カララ*AyKr", 0.99, 10);
  const d = ra.observe("ララ*AyKr", 0.99, 12);
  assertEquals(d.id === c.id, false);

  const tagless = new NameBook();
  const e = tagless.observe("アヤセ*AyKr", 0.99, 10);
  const f = tagless.observe("アヤセ", 0.99, 12);
  assertEquals(f.id === e.id, false);
});

Deno.test("an ambiguous fragment contained by two players never merges", () => {
  const book = new NameBook();
  const unagi = book.observe("うなぎチャハーン", 0.95, 10);
  const other = book.observe("なまえーん", 0.95, 12);
  assertEquals(other.id === unagi.id, false);
  // `なーン` (shape `なーん`) is an ordered subsequence of both long names.
  const clip = book.observe("なーン", 0.9, 14);
  assertEquals(clip.isNew, true);
  assertEquals(clip.id === unagi.id, false);
  assertEquals(clip.id === other.id, false);
});
