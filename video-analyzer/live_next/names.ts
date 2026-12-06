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

import { nameSimilarity, normalizeName } from "./text.ts";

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
 * alone must still be similar; otherwise the merge is refused.
 */
function conflictsOnSharedAffix(alias: string, normalized: string): boolean {
  if (alias === normalized) return false;
  const a = [...alias];
  const b = [...normalized];
  const { prefix, suffix } = sharedAffix(alias, normalized);
  const check = (coreA: string[], coreB: string[]) => {
    if (coreA.length < 2 || coreB.length < 2) return false;
    return nameSimilarity(coreA.join(""), coreB.join("")) < 0.55;
  };
  if (prefix >= 3 && check(a.slice(prefix), b.slice(prefix))) return true;
  if (
    suffix >= 3 &&
    check(a.slice(0, a.length - suffix), b.slice(0, b.length - suffix))
  ) {
    return true;
  }
  return false;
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
    if (!normalized) {
      return { id: 0, name: raw, meaning: null, isNew: false };
    }

    let best: Identity | null = null;
    let bestScore = 0;
    let bestAlias = "";
    for (const identity of this.#identities) {
      let score = 0;
      let alias = "";
      for (const candidate of identity.aliases) {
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
        best = identity;
        bestAlias = alias;
      }
    }

    const threshold = mergeThreshold(normalized, confidence);
    if (
      best && bestScore >= threshold &&
      !conflictsOnSharedAffix(bestAlias, normalized)
    ) {
      best.aliases.add(normalized);
      if (confidence >= best.rawConfidence) {
        best.raw = raw;
        best.rawConfidence = confidence;
      }
      best.lastT = t;
      return {
        id: best.id,
        name: best.canonical ?? best.raw,
        meaning: best.meaning,
        isNew: false,
      };
    }

    const identity: Identity = {
      id: this.#next++,
      aliases: new Set([normalized]),
      raw,
      rawConfidence: confidence,
      canonical: null,
      meaning: null,
      lastT: t,
    };
    this.#identities.push(identity);
    return { id: identity.id, name: raw, meaning: null, isNew: true };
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
