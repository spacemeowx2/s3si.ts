/**
 * Pre-battle ranked-mode hint.
 *
 * The live HUD icon is not the only source of the current rule: Splatoon 3
 * shows the Anarchy rotation (mode name + stages) in the lobby, on the
 * matchmaking/VS screen and again on the result screen.  Those screens are
 * stable for seconds and the rule name is large, so a cheap OCR pass while the
 * context is `menu` / `result_screen` can latch the mode before the battle
 * starts.  The in-battle anchor template still refines Tower Control, but the
 * other three modes no longer have to be guessed from a tiny HUD glyph.
 */

import type { ObjectiveMode } from "./objective_score.ts";

/** A pre-battle hint: one of the four ranked modes, or Turf War. */
export type ModeHint = Exclude<ObjectiveMode, "unknown"> | "turf";

type KeywordEntry = { mode: ModeHint; words: readonly string[] };

/**
 * Rule names in the three UI languages the live path supports.  Normalization
 * strips spaces and punctuation, so entries are stored without them.
 */
const KEYWORDS: readonly KeywordEntry[] = [
  {
    mode: "zones",
    words: [
      "真格区域",
      "真格區域",
      "ガチエリア",
      "splatzones",
      "splatoon3splatzones",
    ],
  },
  {
    mode: "tower",
    words: [
      "真格塔楼",
      "真格塔樓",
      "ガチヤグラ",
      "towercontrol",
    ],
  },
  {
    mode: "rainmaker",
    words: [
      "真格鱼虎",
      "真格魚虎",
      "ガチホコ",
      "rainmaker",
    ],
  },
  {
    mode: "clam",
    words: [
      "真格蛤蜊",
      "真格蛤蠣",
      "ガチアサリ",
      "clamblitz",
    ],
  },
  {
    mode: "turf",
    words: [
      "涂地",
      "塗地",
      "ナワバリバトル",
      "turfwar",
    ],
  },
];

/** Fold full-width forms, case and separators before keyword matching. */
export function normalizeModeText(text: string): string {
  return [...text.normalize("NFKC").toLowerCase()]
    .filter((char) => /\p{L}/u.test(char))
    .join("");
}

/** Match a recognized rule line.  Returns null when no rule name is present. */
export function matchModeText(text: string): ModeHint | null {
  const normalized = normalizeModeText(text);
  if (!normalized) return null;
  for (const entry of KEYWORDS) {
    for (const word of entry.words) {
      if (normalized.includes(word)) return entry.mode;
    }
  }
  // The Japanese RULE banner is a very heavy display font; the line head
  // occasionally reads ホ as 木 or drops the final コ (ガチ木 / 州チホ).  A
  // small edit-distance window recovers those without matching a bare "ガチ".
  for (const entry of KEYWORDS) {
    for (const word of entry.words) {
      if (word.length < 4) continue;
      if (fuzzyIncludes(normalized, word)) return entry.mode;
    }
  }
  return null;
}

function fuzzyIncludes(text: string, word: string): boolean {
  const minLen = Math.max(3, word.length - 1);
  const maxLen = word.length + 1;
  for (let start = 0; start + minLen <= text.length; start++) {
    for (let len = minLen; len <= maxLen && start + len <= text.length; len++) {
      if (editDistance(text.slice(start, start + len), word) <= 2) {
        return true;
      }
    }
  }
  return false;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        prev[j] + 1,
        next[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = next;
  }
  return prev[b.length];
}

/**
 * Confirms a mode after seeing the same rule twice, so one noisy OCR line
 * cannot relabel the battle.  The hint survives `reset()` (a rotation lasts
 * longer than one battle) and `clear()` is only used when a fresh session
 * explicitly reports Turf War or no ranked mode.
 */
export class ModeHintTracker {
  #pending: ModeHint | null = null;
  #hits = 0;
  #hint: ModeHint | null = null;
  #seenAt = -Infinity;
  /** A rotation changes every two hours; ignore a stale latch after 3 h. */
  #ttl = 3 * 3600;

  get hint(): ModeHint | null {
    return this.#hint;
  }

  get mode(): ObjectiveMode | null {
    return this.#hint && this.#hint !== "turf" ? this.#hint : null;
  }

  clear(): void {
    this.#pending = null;
    this.#hits = 0;
    this.#hint = null;
    this.#seenAt = -Infinity;
  }

  /** Feed one recognized line (or the joined lines of a screen). */
  observe(t: number, text: string): ModeHint | null {
    if (this.#hint && t - this.#seenAt > this.#ttl) this.clear();
    const found = matchModeText(text);
    if (!found) return this.#hint;
    if (found === this.#pending) this.#hits++;
    else {
      this.#pending = found;
      this.#hits = 1;
    }
    if (this.#hits >= 2) {
      this.#hint = found;
      this.#seenAt = t;
      this.#pending = null;
      this.#hits = 0;
    }
    return this.#hint;
  }
}
