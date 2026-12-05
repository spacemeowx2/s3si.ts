"""Constrained parsers for Splatoon 3 HUD / result text.

Raw CTC output from a game font is noisy in predictable ways: full-width digits,
``O``/``0`` and ``l``/``1`` confusions, a stray leading glyph from a neighbouring
word, or a Japanese name split by the Chinese recogniser.  Each parser here
applies the smallest grammar that makes the field unambiguous, and reports a
``rejected`` flag instead of inventing a value.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from difflib import SequenceMatcher

_DIGIT_MAP = str.maketrans(
    {
        "O": "0",
        "o": "0",
        "０": "0",
        "１": "1",
        "２": "2",
        "３": "3",
        "４": "4",
        "５": "5",
        "６": "6",
        "７": "7",
        "８": "8",
        "９": "9",
        "I": "1",
        "l": "1",
        "|": "1",
        "!": "1",
        "S": "5",
        "B": "8",
        "Z": "2",
        "G": "6",
        "g": "9",
        "q": "9",
        "D": "0",
        "：": ":",
        "﹕": ":",
        "·": ":",
        "•": ":",
    }
)


def normalize_digits(text: str) -> str:
    return unicodedata.normalize("NFKC", text).translate(_DIGIT_MAP)


@dataclass
class TimerReading:
    seconds: int | None
    text: str
    confidence: float
    rejected: bool = False

    @property
    def mmss(self) -> str | None:
        if self.seconds is None:
            return None
        return f"{self.seconds // 60}:{self.seconds % 60:02d}"


_TIMER_RE = re.compile(r"^\s*([0-5])\s*[:.]?\s*([0-5][0-9])\s*$")


def parse_timer(text: str, confidence: float = 0.0) -> TimerReading:
    """Parse the top-HUD battle timer (``m:ss``)."""
    raw = normalize_digits(text)
    compact = re.sub(r"\s+", "", raw)
    m = _TIMER_RE.match(compact)
    if not m:
        # A missing colon still leaves exactly three digits, but only trust it
        # when the first digit is 0-5 and the last two are a valid second count.
        digits = re.sub(r"\D", "", compact)
        if len(digits) == 3:
            m = re.match(r"^([0-5])([0-5][0-9])$", digits)
            if m:
                return TimerReading(
                    int(m.group(1)) * 60 + int(m.group(2)), text, confidence
                )
        if len(digits) == 2:
            return TimerReading(int(digits[0]) * 60 + int(digits[1]), text, confidence)
        return TimerReading(None, text, confidence, rejected=True)
    minutes, seconds = int(m.group(1)), int(m.group(2))
    return TimerReading(minutes * 60 + seconds, text, confidence)


_RESPAWN_RE = re.compile(r"复活.*?剩.*?(\d{1,2})\s*秒|剩.*?(\d{1,2})\s*秒")


@dataclass
class RespawnReading:
    seconds: int | None
    text: str
    confidence: float
    rejected: bool = False


def parse_respawn(text: str, confidence: float = 0.0) -> RespawnReading:
    raw = normalize_digits(text)
    compact = re.sub(r"\s+", "", raw)
    if "秒" not in compact:
        return RespawnReading(None, text, confidence, rejected=True)
    m = _RESPAWN_RE.search(compact)
    if not m:
        return RespawnReading(None, text, confidence, rejected=True)
    value = m.group(1) or m.group(2)
    seconds = int(value)
    if seconds > 30:
        return RespawnReading(None, text, confidence, rejected=True)
    return RespawnReading(seconds, text, confidence)


_DEATH_CAUSE_RE = re.compile(r"因(.+?)而阵亡")
_DEATH_PLAYER_RE = re.compile(r"被(.+?)(?:击倒|阵亡|打飞)")
_DEATH_SHORT_RE = re.compile(r"(.+?)(?:击倒了你|把你击倒)")


@dataclass
class DeathReading:
    kind: str | None  # "cause" | "player" | "unknown"
    value: str | None
    text: str
    confidence: float
    rejected: bool = False


def parse_death(lines: list[str], confidence: float = 0.0) -> DeathReading:
    """Parse the centre-screen death message.

    Observed forms:
      * ``因鱼雷而阵亡!``          -> cause = 鱼雷
      * ``被<player>阵亡!``        -> player = <player>
      * ``被<player>击倒!``        -> player = <player>
    """
    text = "".join(part.strip() for part in lines if part.strip())
    compact = re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))
    m = _DEATH_CAUSE_RE.search(compact)
    if m:
        return DeathReading("cause", m.group(1), text, confidence)
    m = _DEATH_PLAYER_RE.search(compact)
    if m:
        return DeathReading("player", m.group(1), text, confidence)
    m = _DEATH_SHORT_RE.search(compact)
    if m:
        return DeathReading("player", m.group(1), text, confidence)
    if not compact:
        return DeathReading(None, None, text, confidence, rejected=True)
    return DeathReading("unknown", compact, text, confidence)


# ---------------------------------------------------------------------------
# Result screen
# ---------------------------------------------------------------------------

_OUTCOME_RE = re.compile(r"(WIN|LOSE|VICTORY|DEFEAT|获胜|胜利|败北|失败)", re.I)
_COUNT_RE = re.compile(r"([0-9]{1,4})\s*计\s*数")
_POINTS_RE = re.compile(r"([0-9]{1,4})\s*[pP]")


@dataclass
class JudgementReading:
    outcome: str | None
    my_count: int | None
    enemy_count: int | None
    my_points: int | None
    enemy_points: int | None
    texts: list[str]
    confidence: float
    rejected: bool = False


def parse_outcome(texts: list[str]) -> str | None:
    for text in texts:
        m = _OUTCOME_RE.search(unicodedata.normalize("NFKC", text))
        if m:
            token = m.group(1).upper()
            if token in {"WIN", "VICTORY", "获胜", "胜利"}:
                return "WIN"
            return "LOSE"
    # The splash font is hand-drawn; the head often reads only "Wn" or "LGYs".
    # The leading letter is reliable, so use it as a constrained fallback.
    for text in texts:
        letters = re.sub(r"[^A-Za-z\u4e00-\u9fff]", "", unicodedata.normalize("NFKC", text))
        if not letters:
            continue
        first = letters[0]
        if first in "Ww" or "胜" in letters or "赢" in letters:
            return "WIN"
        if first in "Ll" or "败" in letters or "输" in letters:
            return "LOSE"
    return None


def parse_judgement(
    outcome_texts: list[str],
    left_texts: list[str],
    right_texts: list[str],
) -> JudgementReading:
    outcome = parse_outcome(outcome_texts)
    all_texts = [*outcome_texts, *left_texts, *right_texts]
    joined_left = " ".join(left_texts)
    joined_right = " ".join(right_texts)

    def count_of(text: str) -> int | None:
        m = _COUNT_RE.search(normalize_digits(text))
        return int(m.group(1)) if m else None

    def points_of(text: str) -> int | None:
        m = _POINTS_RE.search(normalize_digits(text))
        return int(m.group(1)) if m else None

    my_count = count_of(joined_left)
    enemy_count = count_of(joined_right)
    my_points = points_of(joined_left)
    enemy_points = points_of(joined_right)

    # In some modes the two counters are rendered as one wide row; fall back to
    # positional splitting of the collected numbers.
    if my_count is None or enemy_count is None:
        nums = [int(x) for x in re.findall(r"([0-9]{1,4})\s*计\s*数", normalize_digits(" ".join(all_texts)))]
        if len(nums) >= 2:
            my_count, enemy_count = nums[0], nums[1]
    if my_points is None or enemy_points is None:
        nums = [int(x) for x in re.findall(r"([0-9]{1,4})\s*[pP]", normalize_digits(" ".join(all_texts)))]
        if len(nums) >= 2:
            my_points, enemy_points = nums[0], nums[1]

    rejected = outcome is None and my_count is None and my_points is None
    conf = 1.0 if outcome and my_count is not None and my_points is not None else 0.5
    return JudgementReading(
        outcome, my_count, enemy_count, my_points, enemy_points, all_texts, conf, rejected
    )


# ---------------------------------------------------------------------------
# Names / closed-set matching
# ---------------------------------------------------------------------------

_TILDE = str.maketrans({"〜": "~", "～": "~", "∼": "~", "！": "!", "　": " "})


def normalize_name(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).translate(_TILDE)
    text = re.sub(r"\s+", "", text)
    return text.strip("!~・.,。、")


def name_similarity(hypothesis: str, candidate: str) -> float:
    """Similarity in [0, 1] that tolerates OCR junk around a known name."""
    hyp = normalize_name(hypothesis)
    cand = normalize_name(candidate)
    if not hyp or not cand:
        return 0.0
    best = 0.0
    lo = max(0, len(cand) - 3)
    hi = min(len(hyp), len(cand) + 4)
    # Compare against every window of roughly the candidate's length; OCR often
    # prepends the tail of 击倒了 or appends a trailing punctuation glyph.
    for width in range(lo, hi + 1):
        for start in range(0, len(hyp) - width + 1):
            window = hyp[start : start + width]
            ratio = SequenceMatcher(None, window, cand).ratio()
            # A prefix match is stronger evidence than a middle match.
            if start <= 4:
                ratio += 0.02
            best = max(best, ratio)
    return min(best, 1.0)


def match_name(
    hypothesis: str,
    roster: list[str],
    *,
    min_score: float = 0.45,
) -> tuple[str | None, float, float]:
    """Return ``(best_name, score, margin)`` for a closed set."""
    scored = sorted(
        ((cand, name_similarity(hypothesis, cand)) for cand in roster),
        key=lambda item: item[1],
        reverse=True,
    )
    if not scored or scored[0][1] < min_score:
        return None, scored[0][1] if scored else 0.0, 0.0
    margin = scored[0][1] - (scored[1][1] if len(scored) > 1 else 0.0)
    return scored[0][0], scored[0][1], margin


def vote_names(
    hypotheses: Iterable[tuple[str, float]],
    roster: list[str],
) -> tuple[str | None, float, dict[str, float]]:
    """Aggregate multiple per-frame name readings against a roster.

    Each hypothesis contributes ``confidence * similarity`` to every roster
    entry; the winner also needs to beat the runner-up by a small margin.
    """
    totals = {name: 0.0 for name in roster}
    count = 0
    for text, conf in hypotheses:
        if not text.strip():
            continue
        count += 1
        for name in roster:
            totals[name] += max(conf, 0.05) * name_similarity(text, name)
    if not totals or count == 0:
        return None, 0.0, totals
    ranked = sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
    top, top_score = ranked[0]
    runner = ranked[1][1] if len(ranked) > 1 else 0.0
    if top_score <= 0 or (runner > 0 and top_score / runner < 1.02):
        return None, top_score, totals
    return top, top_score, totals
