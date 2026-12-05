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
 * name is still the same name.  Low-confidence readings get a looser bound
 * because the recognizer is the source of the variance, not the player.
 */
function mergeThreshold(normalized: string, confidence: number): number {
  const length = [...normalized].length;
  if (length <= 2) return 1;
  const base = length <= 4 ? 0.7 : length <= 8 ? 0.55 : 0.5;
  // A very confident reading is slightly less likely to be a variant of a
  // different name; a barely-readable row is more likely one.
  return confidence >= 0.95 ? base + 0.03 : base;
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
    for (const identity of this.#identities) {
      let score = 0;
      for (const alias of identity.aliases) {
        if (alias === normalized) {
          score = 1;
          break;
        }
        score = Math.max(score, nameSimilarity(alias, normalized));
      }
      if (score > bestScore) {
        bestScore = score;
        best = identity;
      }
    }

    const threshold = mergeThreshold(normalized, confidence);
    if (best && bestScore >= threshold) {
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
