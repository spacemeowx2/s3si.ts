/**
 * Shared text folding for player-name comparison.
 *
 * The kill feed, the roster matcher and the temporal row tracker all read the
 * same stylised Japanese/Latin names with different OCR errors.  They must fold
 * the text identically or one stage will split an identity the next stage keeps
 * together, so the normalization lives here instead of in three modules.
 */

function foldNameKana(value: string): string {
  const normalized = value.normalize("NFKC").toLowerCase();
  let kana = "";
  for (const char of normalized) {
    const code = char.charCodeAt(0);
    kana += code >= 0x30a1 && code <= 0x30f6
      ? String.fromCharCode(code - 0x60)
      : char;
  }
  return kana;
}

/** NFKC, katakana -> hiragana, lowercase, strip punctuation/particles. */
export function normalizeName(value: string): string {
  // 「」『』 are quote glyphs the feed can pick up around a row; stripping them
  // is harmless for names and keeps the OCR and temporal folds identical.
  // The prolonged sound mark `ー` is stripped too so an OCR drop/addition of
  // one long-vowel glyph stays a one-edit difference (e.g. `みがたけ-たのしU`
  // vs `みがたけーたのし`).  Use `normalizeNameShape` for fragment checks
  // where the mark must count as a real glyph.
  return foldNameKana(value).replace(
    /[\s!！。、,.?？~〜\-ー_|「」『』]/g,
    "",
  );
}

/**
 * Normalization for containment/fragment checks: like `normalizeName`, but
 * keeps the prolonged sound mark `ー` and clan-tag delimiters (`*`, `[...]`).
 *
 * Stripping `ー` turns a clipped long katakana read like `なーン` into a
 * two-glyph string (`なん`) and hides how much of the name actually survived
 * OCR.  Keeping it here gives fragment merging an honest glyph count without
 * weakening the edit-distance merge contract.
 */
export function normalizeNameShape(value: string): string {
  return foldNameKana(value).replace(
    /[\s!！。、,.?？~〜\-_|「」『』]/g,
    "",
  );
}

/** True when every glyph of `needle` appears in order inside `haystack`. */
export function isOrderedSubsequence(
  needle: string,
  haystack: string,
): boolean {
  const target = [...needle];
  if (!target.length) return false;
  let index = 0;
  for (const char of haystack) {
    if (char === target[index]) {
      index++;
      if (index === target.length) return true;
    }
  }
  return false;
}

/** Levenshtein distance over Unicode code points. */
export function editDistance(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  if (!left.length || !right.length) return Math.max(left.length, right.length);
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const current = new Array<number>(right.length + 1);
    current[0] = i;
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

/** 1 = identical, 0 = unrelated.  Inputs are normalized before comparison. */
export function nameSimilarity(a: string, b: string): number {
  const left = normalizeName(a);
  const right = normalizeName(b);
  if (!left.length || !right.length) return 0;
  if (left === right) return 1;
  return 1 - editDistance(left, right) / Math.max(left.length, right.length);
}
