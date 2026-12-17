/**
 * Victim identity book for the live kill feed.
 *
 * OCR re-reads the same player name with different glyph errors, and a player
 * can be splatted several times in one match.  These are two separate
 * problems:
 *
 *   display  one row per opponent, with one name and one Chinese meaning;
 *   counting a decoded kill row is a kill even when the spelling changed.
 *
 * This module only answers identity.  It never merges rows for counting: a
 * new feed row is a new kill even when it is the same player.  A reading joins
 * an identity when the normalized edit distance is small enough for the name
 * length and the OCR confidence; a low-confidence reading is allowed to be a
 * variant of an established identity.  The vision LLM reads the whole card and
 * supplies the canonical name and its meaning, merging identities that OCR
 * kept apart.
 */

import {
  isOrderedSubsequence,
  nameSimilarity,
  normalizeName,
  normalizeNameShape,
} from "./text.ts";

// Kept as public exports of this module so existing callers (and names.test.ts)
// keep importing the same names.
export { nameSimilarity, normalizeName };

/**
 * Merge threshold for one OCR reading against an identity.
 *
 * Short names need near-exact agreement; one glyph of noise in a four-glyph
 * name is still the same name.  Longer names keep a tighter bound (0.72 from
 * 9 glyphs up): on a real match `アヤセ*AyKr` and `カララ*AyKr` differ by one
 * three-glyph clan/player tag and scored 0.667, which merged two players into
 * one victim.  Low-confidence readings get a looser bound because the
 * recognizer is the source of the variance, not the player.
 */
function mergeThreshold(normalized: string, confidence: number): number {
  const length = [...normalized].length;
  if (length <= 2) return 1;
  const base = length <= 4 ? 0.7 : length <= 8 ? 0.65 : 0.72;
  // A very confident reading is slightly less likely to be a variant of a
  // different name; a barely-readable row is more likely one.
  return confidence >= 0.95 ? base + 0.03 : base;
}

/** Longest common prefix/suffix length shared by two normalized names. */
function sharedAffix(left: string, right: string): {
  prefix: number;
  suffix: number;
} {
  const a = [...left];
  const b = [...right];
  const max = Math.min(a.length, b.length) - 1;
  let prefix = 0;
  while (prefix < max && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < max &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) suffix++;
  return { prefix, suffix };
}

/**
 * Two names that share a clan tag or a player-set suffix (`*AyKr`, `[TAG]`)
 * can look similar while naming different players.  When the shared affix is
 * at least 3 glyphs and both leftover cores are at least 2 glyphs, the cores
 * alone must still be similar; otherwise the merge is refused.  Tagged affixes
 * also compare a one-glyph core against a longer core (`ララ*AyKr` vs
 * `カララ*AyKr`) while still allowing one-glyph OCR noise in ordinary names
 * (`すみだか` vs `すみだが`).
 */
function conflictsOnSharedAffix(alias: string, normalized: string): boolean {
  if (alias === normalized) return false;
  const a = [...alias];
  const b = [...normalized];
  const { prefix, suffix } = sharedAffix(alias, normalized);
  const conflict = (coreA: string[], coreB: string[], affix: string) => {
    const tagged = /[*@#[\]]/.test(affix);
    if (tagged) {
      if (!coreA.length || !coreB.length) return false;
      if (coreA.length === 1 && coreB.length === 1) return false;
    } else if (coreA.length < 2 || coreB.length < 2) {
      return false;
    }
    return nameSimilarity(coreA.join(""), coreB.join("")) < 0.55;
  };
  if (
    prefix >= 3 &&
    conflict(
      a.slice(prefix),
      b.slice(prefix),
      a.slice(0, prefix).join(""),
    )
  ) return true;
  if (
    suffix >= 3 &&
    conflict(
      a.slice(0, a.length - suffix),
      b.slice(0, b.length - suffix),
      a.slice(a.length - suffix).join(""),
    )
  ) {
    return true;
  }
  return false;
}

/** Split a normalized name shape into its core and an explicit clan tag. */
function splitTag(shape: string): { core: string; tag: string } {
  const leading = shape.match(/^\[[^\]]*\]/);
  if (leading) {
    return { core: shape.slice(leading[0].length), tag: leading[0] };
  }
  const trailing = shape.match(/\[[^\]]*\]$/);
  if (trailing) {
    return {
      core: shape.slice(0, shape.length - trailing[0].length),
      tag: trailing[0],
    };
  }
  const marker = shape.search(/[*@#]/);
  if (marker > 0) {
    return { core: shape.slice(0, marker), tag: shape.slice(marker) };
  }
  return { core: shape, tag: "" };
}

/**
 * Is `shorter` a partial OCR clip of `longer`?
 *
 * Only long-enough shapes qualify: a one/two-glyph reading is a plausible
 * standalone player name (`ん`, `さ`, `あい`), not a fragment.  Five-glyph
 * katakana names clipped by OCR still keep `ー` in their shape (`なーん`), so
 * three glyphs is the conservative floor.  Clan-tagged names must carry the
 * exact same tag and a core of at least three glyphs, so `ララ*AyKr` or
 * `アヤセ*AyKr` never collapses into `カララ*AyKr`.
 */
function isFragmentShape(shorter: string, longer: string): boolean {
  const shortLength = [...shorter].length;
  const longLength = [...longer].length;
  if (shortLength < 3 || shortLength >= longLength) return false;
  const shortTag = splitTag(shorter);
  const longTag = splitTag(longer);
  if (shortTag.tag || longTag.tag) {
    if (shortTag.tag !== longTag.tag) return false;
    const shortCoreLength = [...shortTag.core].length;
    if (shortCoreLength < 3) return false;
    if (
      shortCoreLength <= 3 &&
      longTag.core.includes(shortTag.core)
    ) return false;
    return isOrderedSubsequence(shortTag.core, longTag.core);
  }
  // A clean three-glyph prefix/suffix (`さとう` inside `さとうざかな`) is a
  // plausible complete name; only non-contiguous OCR gaps (like `なーン`
  // from `うなぎチャハーン`) or a four-glyph contiguous clip qualify.
  if (shortLength <= 3 && longer.includes(shorter)) return false;
  return isOrderedSubsequence(shorter, longer);
}

function fragmentMergeTarget(
  identities: readonly Identity[],
  shape: string,
): Identity | null {
  const candidates: Identity[] = [];
  for (const entry of identities) {
    for (const existingShape of entry.shapes) {
      if (
        isFragmentShape(shape, existingShape) ||
        isFragmentShape(existingShape, shape)
      ) {
        candidates.push(entry);
        break;
      }
    }
  }
  // Containment in two established players is ambiguous: a partial clip must
  // never pick a winner by similarity or arrival order.
  return candidates.length === 1 ? candidates[0]! : null;
}

export type NameObservation = {
  /** stable identity for this battle */
  id: number;
  /** display name: LLM canonical if known, else the best OCR reading */
  name: string;
  meaning: string | null;
  /** true when this reading created a new identity */
  isNew: boolean;
};

type Identity = {
  id: number;
  /** normalized OCR variants seen for this player */
  aliases: Set<string>;
  /** long-vowel-preserving shapes for containment/fragment matching */
  shapes: Set<string>;
  /** best raw OCR reading, used until the LLM answers */
  raw: string;
  rawConfidence: number;
  /** canonical name + meaning from the vision LLM */
  canonical: string | null;
  meaning: string | null;
  lastT: number;
};

export class NameBook {
  #identities: Identity[] = [];
  #next = 1;

  observe(text: string, confidence: number, t: number): NameObservation {
    const raw = text.trim();
    const normalized = normalizeName(raw);
    const shape = normalizeNameShape(raw);
    if (!normalized) {
      return { id: 0, name: raw, meaning: null, isNew: false };
    }

    let best: Identity | null = null;
    let bestScore = 0;
    let bestAlias = "";
    for (const entry of this.#identities) {
      let score = 0;
      let alias = "";
      for (const candidate of entry.aliases) {
        const similarity = candidate === normalized
          ? 1
          : nameSimilarity(candidate, normalized);
        if (similarity > score) {
          score = similarity;
          alias = candidate;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = entry;
        bestAlias = alias;
      }
    }

    const threshold = mergeThreshold(normalized, confidence);
    const similar = !!best && bestScore >= threshold &&
      !conflictsOnSharedAffix(bestAlias, normalized);
    // A clipped OCR read (`なーン`) is not edit-distance close to the full
    // name (`うなぎチャハーン`), so containment is the second, stricter path.
    // It only fires when exactly one established identity contains (or is
    // contained by) the reading; an ambiguous clip never merges.
    const target = similar
      ? best!
      : fragmentMergeTarget(this.#identities, shape);
    if (target) {
      target.aliases.add(normalized);
      target.shapes.add(shape);
      const targetRawShape = normalizeNameShape(target.raw);
      if (
        confidence >= target.rawConfidence ||
        [...shape].length > [...targetRawShape].length
      ) {
        target.raw = raw;
        target.rawConfidence = confidence;
      }
      target.lastT = t;
      return {
        id: target.id,
        name: target.canonical ?? target.raw,
        meaning: target.meaning,
        isNew: false,
      };
    }

    const created: Identity = {
      id: this.#next++,
      aliases: new Set([normalized]),
      shapes: new Set([shape]),
      raw,
      rawConfidence: confidence,
      canonical: null,
      meaning: null,
      lastT: t,
    };
    this.#identities.push(created);
    return { id: created.id, name: raw, meaning: null, isNew: true };
  }

  /**
   * Apply the vision LLM reading.  The LLM name is authoritative for this
   * identity; if another identity already carries the same name, both are the
   * same player and are merged.  Returns the surviving identity id.
   */
  applyLlm(
    id: number,
    name: string,
    meaning: string | null,
  ):
    | { id: number; name: string; meaning: string | null; merged: number[] }
    | null {
    const target = this.#identities.find((item) => item.id === id);
    if (!target) return null;
    const normalized = normalizeName(name);
    if (!normalized) return null;
    target.canonical = name;
    target.meaning = meaning;
    target.aliases.add(normalized);
    target.shapes.add(normalizeNameShape(name));

    // The LLM read a name that already exists (or matches after stripping
    // kana dakuten/handakuten marks, e.g. おあけ vs おあげ): fold the new
    // identity into the older one and keep the newer canonical spelling.
    const baseKey = (s: string) =>
      normalizeName(s).normalize("NFKD").replace(/[\u3099\u309a]/g, "");
    const targetBase = baseKey(name);
    const other = this.#identities.find((item) => {
      if (item === target) return false;
      const existing = item.canonical ?? item.raw;
      return nameSimilarity(existing, name) >= 0.99 ||
        (targetBase.length >= 2 && baseKey(existing) === targetBase);
    });
    if (other) {
      for (const alias of target.aliases) other.aliases.add(alias);
      for (const shape of target.shapes) other.shapes.add(shape);
      if (!other.meaning && target.meaning) other.meaning = target.meaning;
      if (!other.canonical) {
        other.canonical = name;
        other.meaning = meaning;
      }
      other.lastT = Math.max(other.lastT, target.lastT);
      this.#identities = this.#identities.filter((item) => item !== target);
      return {
        id: other.id,
        name: other.canonical ?? other.raw,
        meaning: other.meaning,
        merged: [target.id],
      };
    }
    return {
      id: target.id,
      name: target.canonical ?? target.raw,
      meaning: target.meaning,
      merged: [],
    };
  }

  /** Canonical enemy names already resolved by the LLM in this battle. */
  knownNames(): string[] {
    const seen = new Set<string>();
    for (const identity of this.#identities) {
      if (identity.canonical) seen.add(identity.canonical);
    }
    return [...seen];
  }

  get(id: number): { name: string; meaning: string | null } | null {
    const identity = this.#identities.find((item) => item.id === id);
    if (!identity) return null;
    return {
      name: identity.canonical ?? identity.raw,
      meaning: identity.meaning,
    };
  }

  reset(): void {
    this.#identities = [];
    this.#next = 1;
  }
}
