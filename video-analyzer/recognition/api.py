"""High-level Splatoon 3 UI OCR API.

Every method takes a BGR ``numpy`` frame (or a crop) and returns a small typed
result.  Nothing here depends on the legacy scene/ROI models in this repo; the
only assumptions are the 1920x1080 UI layout in :mod:`geometry` and white text.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Iterable, Sequence

import cv2
import numpy as np

from . import geometry as g
from .digits import DigitReader, _softmax
from .engine import OcrEngine, TextResult, find_text_lines, split_columns
from .parsing import (
    DeathReading,
    JudgementReading,
    RespawnReading,
    TimerReading,
    _POINTS_RE,
    match_name,
    normalize_digits,
    normalize_name,
    parse_death,
    parse_judgement,
    parse_respawn,
    parse_timer,
)


@dataclass
class KillFeedRow:
    text: str
    marker: str | None
    victim: str | None
    victim_score: float = 0.0
    margin: float = 0.0
    confidence: float = 0.0
    box: tuple[int, int, int, int] = (0, 0, 0, 0)
    raw_zh: str = ""
    raw_ja: str = ""


@dataclass
class ResultRow:
    team: str | None
    name: str | None
    name_score: float
    points: int | None
    kills: int | None = None
    deaths: int | None = None
    specials: int | None = None
    raw_name: str = ""
    raw_points: str = ""
    y: int = 0
    name_margin: float = 0.0


@dataclass
class BannerReading:
    name: str | None
    player_id: str | None
    raw: list[str] = field(default_factory=list)
    confidence: float = 0.0


_KILL_PREFIXES = ("击倒了", "击倒", "打倒了", "助攻", "协助击倒", "被击倒")
_ASSIST_MARKERS = ("助攻", "协助")


class SplatoonOCR:
    """Reader for the Splatoon 3 fields the recognition stack depends on."""

    def __init__(
        self,
        model_dir: str | Path | None = None,
        providers: Sequence[str] | None = None,
    ) -> None:
        self.engine = OcrEngine(model_dir=model_dir, providers=providers)
        self.digits = DigitReader()

    # -- frame helpers -------------------------------------------------
    @staticmethod
    def _crop(frame: np.ndarray, box: g.Box) -> tuple[np.ndarray, tuple[int, int, int, int]]:
        h, w = frame.shape[:2]
        x1, y1, x2, y2 = box.scaled(w, h)
        x1 = max(0, min(x1, w - 1))
        x2 = max(x1 + 1, min(x2, w))
        y1 = max(0, min(y1, h - 1))
        y2 = max(y1 + 1, min(y2, h))
        return frame[y1:y2, x1:x2], (x1, y1, x2, y2)

    def _lines(
        self,
        crop: np.ndarray,
        *,
        threshold: int = 190,
        min_height: int = 8,
        max_lines: int = 6,
    ) -> list[tuple[int, int, int, int]]:
        return find_text_lines(
            crop, threshold=threshold, min_height=min_height, max_lines=max_lines
        )

    # -- battle HUD ----------------------------------------------------
    def timer(self, frame: np.ndarray) -> TimerReading:
        crop, _ = self._crop(frame, g.TIMER)
        lines = self._lines(crop, min_height=18, max_lines=3)
        if not lines:
            return parse_timer("", 0.0)
        # The digits are the tallest, widest line in the plate.
        lines.sort(key=lambda b: (b[3] - b[1]) * (b[2] - b[0]), reverse=True)
        best: TimerReading | None = None
        for x1, y1, x2, y2 in lines[:3]:
            line = crop[y1:y2, x1:x2]
            digit = self.digits.read(cv2.cvtColor(line, cv2.COLOR_BGR2GRAY), count=3)
            if digit is not None:
                text, conf = digit
                minutes, seconds = int(text[0]), int(text[1:])
                if 0 <= minutes <= 5 and 0 <= seconds < 60 and conf >= 0.75:
                    return TimerReading(minutes * 60 + seconds, text, conf)
            for lang in ("zh", "ja"):
                res = self.engine.line(line, lang=lang, pad=3)
                reading = parse_timer(res.text, res.confidence)
                if not reading.rejected:
                    return reading
                if best is None or res.confidence > best.confidence:
                    best = reading
        return best or parse_timer("", 0.0)

    def respawn(self, frame: np.ndarray) -> RespawnReading:
        crop, _ = self._crop(frame, g.RESPAWN)
        lines = self._lines(crop, min_height=14, max_lines=2)
        best: RespawnReading | None = None
        candidates = [f"离复活还剩{d:02d}秒" for d in range(31)]
        scored: list[tuple[int, float, str]] = []
        for x1, y1, x2, y2 in lines:
            line = crop[y1:y2, x1:x2]
            # Grammar-constrained CTC over the whole countdown string.  This
            # is more reliable than decoding the digits directly: the Chinese
            # head sees 3 vs 8 correctly in context even when its argmax is off.
            ranked = self.engine.score_texts(line, candidates, lang="zh")
            if ranked and ranked[0][1] > float("-inf"):
                candidate = ranked[0][0]
                value = int(candidate[5:7])
                # A template decoder always returns its best candidate, so a
                # finite CTC score is not evidence that a countdown is on
                # screen: random UI text scored -65 on verified non-death
                # frames, better than some real countdowns (-71..-94), and
                # CTC rank margins overlap too.  Require the open-vocabulary
                # head to decode the countdown phrase on the same line as a
                # second, independent view.  The digit is not compared: on a
                # dim/occluded line the head may see "0B" while the template
                # still gets the digit right.  This is a decoder-consistency
                # check, not a tuned screen threshold.
                check = normalize_digits(
                    self.engine.line(line, lang="zh", pad=3).text
                )
                if "秒" in check and "复活" in check:
                    scored.append((value, ranked[0][1], candidate))
            # No glyph-only fallback here: on a verified non-death frame a
            # railing segmented as a "3" with 0.999 confidence.  Without the
            # countdown phrase there is no way to tell that from a real
            # countdown, so the open-vocabulary path below (which requires
            # "秒") is the only fallback.
            for lang in ("zh", "ja"):
                res = self.engine.line(line, lang=lang, pad=3)
                reading = parse_respawn(res.text, res.confidence)
                if not reading.rejected:
                    if best is None or reading.confidence > best.confidence:
                        best = reading
        if scored:
            scored.sort(key=lambda item: item[1], reverse=True)
            return RespawnReading(scored[0][0], scored[0][2], 0.95)
        return best or parse_respawn("", 0.0)

    def death(self, frame: np.ndarray) -> DeathReading:
        crop, _ = self._crop(frame, g.DEATH)
        lines = self._lines(crop, threshold=205, min_height=20, max_lines=4)
        # The center message is large; drop tiny stray UI fragments.
        lines = [b for b in lines if (b[3] - b[1]) >= 24]
        texts: list[str] = []
        confs: list[float] = []
        for x1, y1, x2, y2 in lines:
            line = crop[y1:y2, x1:x2]
            res = self.engine.line(line, lang="zh", pad=3)
            if res.text.strip():
                texts.append(res.text)
                confs.append(res.confidence)
        return parse_death(texts, float(np.mean(confs)) if confs else 0.0)

    def killfeed(
        self,
        frame: np.ndarray,
        roster: Sequence[str] | None = None,
        *,
        fast: bool = False,
    ) -> list[KillFeedRow]:
        crop, _ = self._crop(frame, g.KILLFEED)
        lines = self._lines(crop, threshold=200, min_height=18, max_lines=3)
        tx1 = g.KILLFEED_TEXT.x1 - g.KILLFEED.x1
        tx2 = g.KILLFEED_TEXT.x2 - g.KILLFEED.x1
        # Tighten each line: the dark bar's outline and the weapon icon can make
        # the row projection merge a 35 px text line into an 80 px box.
        tight: list[tuple[int, int, int, int]] = []
        for bx1, by1, bx2, by2 in lines:
            sub = find_text_lines(crop[by1:by2, bx1:bx2], threshold=215, min_height=16, max_lines=2)
            if sub:
                sx1, sy1, sx2, sy2 = max(sub, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
                tight.append((bx1 + sx1, by1 + sy1, bx1 + sx2, by1 + sy2))
            else:
                tight.append((bx1, by1, bx2, by2))
        rows: list[KillFeedRow] = []
        for bx1, by1, bx2, by2 in tight:
            # Ignore the icon block; keep the white text line only.
            x1 = max(bx1, tx1)
            x2 = min(bx2, tx2)
            if x2 - x1 < 40:
                continue
            line = crop[by1:by2, x1:x2]
            zh = self.engine.line(line, lang="zh", pad=2)
            ja = self.engine.line(line, lang="ja", pad=2)
            marker = self._marker(zh.text or ja.text)
            # Split off the fixed Chinese verb so CTC only sees the name.
            name_line = line
            try:
                cols = split_columns(line, threshold=195, gap=3, min_width=4)
                prefix_len = 2 if ("助攻" in zh.text or "协助" in zh.text) else 3
                if len(cols) > prefix_len:
                    start = max(0, cols[prefix_len][0] - 2)
                    name_line = line[:, start:]
            except Exception:
                pass
            victim_name = None
            score = margin = 0.0
            if roster:
                victim_name, score, margin, _ = self.engine.match_roster(
                    name_line, list(roster), fast=fast
                )
            rows.append(
                KillFeedRow(
                    text=(ja.text or zh.text).strip(),
                    marker=marker,
                    victim=victim_name,
                    victim_score=score,
                    margin=margin,
                    confidence=ja.confidence,
                    box=(x1, by1, x2, by2),
                    raw_zh=zh.text,
                    raw_ja=ja.text,
                )
            )
        marked = [row for row in rows if row.marker]
        if marked:
            rows = marked
        return rows

    @staticmethod
    def _marker(text: str) -> str | None:
        if any(m in text for m in _ASSIST_MARKERS):
            return "assist"
        if any(p in text for p in _KILL_PREFIXES):
            return "kill"
        return None

    # -- result screens ------------------------------------------------
    def judgement(self, frame: np.ndarray) -> JudgementReading:
        out_crop, _ = self._crop(frame, g.JUDGEMENT_OUTCOME)
        left_crop, _ = self._crop(frame, g.JUDGEMENT_LEFT)
        right_crop, _ = self._crop(frame, g.JUDGEMENT_RIGHT)
        outcome_texts = self._ocr_lines(out_crop, "zh", min_height=30)
        my_count, my_points, ltexts = self._read_bar(left_crop)
        enemy_count, enemy_points, rtexts = self._read_bar(right_crop)
        left_texts = ltexts
        right_texts = rtexts
        # The outcome splash is English but the Chinese head reads it reliably;
        # add the Japanese head when it is not found.
        reading = parse_judgement(outcome_texts, left_texts, right_texts)
        if reading.outcome is None:
            reading = parse_judgement(
                self._ocr_lines(out_crop, "ja", min_height=30),
                left_texts,
                right_texts,
            )
        reading.my_count = my_count
        reading.enemy_count = enemy_count
        reading.my_points = my_points
        reading.enemy_points = enemy_points
        # Knockout consistency: the side with no count shown (完胜/完败) won,
        # and the other side's count is 0 by definition.
        if reading.my_count is None and reading.enemy_points == 0:
            reading.enemy_count = 0
        if reading.enemy_count is None and reading.my_points == 0:
            reading.my_count = 0
        reading.rejected = reading.outcome is None and my_count is None and my_points is None
        return reading

    def _read_bar(self, crop: np.ndarray) -> tuple[int | None, int | None, list[str]]:
        """Read a judgement bar: count on top, points below.

        Counts stay on a CTC grammar (``NN计数``); points use the digit glyph
        classifier because the trailing ``p`` is routinely read as ``0``
        (300p -> 3000) by the general recogniser.
        """
        raw_lines = self._lines(crop, threshold=190, min_height=12, max_lines=8)
        boxes: list[tuple[int, int, int, int]] = []
        for x1, y1, x2, y2 in raw_lines:
            if y2 - y1 > 40:
                boxes.extend(_split_stacked(crop, (x1, y1, x2, y2), 190))
            else:
                boxes.append((x1, y1, x2, y2))
        texts: list[str] = []
        count: int | None = None
        points: int | None = None
        point_lines: list[tuple[np.ndarray, str]] = []
        for x1, y1, x2, y2 in boxes:
            line = crop[y1:y2, x1:x2]
            text = self.engine.line(line, lang="zh", pad=3).text.strip()
            if not text:
                continue
            texts.append(text)
            if "计数" in text and count is None:
                ranked = self.engine.score_texts(
                    line, [f"{v}计数" for v in range(0, 101)], lang="zh"
                )
                if ranked and ranked[0][1] > float("-inf"):
                    m = re.search(r"(\d+)", ranked[0][0])
                    if m:
                        count = int(m.group(1))
            elif any(ch.isdigit() for ch in text) or text.lower().endswith("p"):
                point_lines.append((line, text))
        if "完胜" in "".join(texts) or "完败" in "".join(texts):
            if count is not None and count > 0 and not any("计数" in t for t in texts):
                count = None
        # Points: prefer the classifier; it sees 300p as 300, not 3000.
        for line, text in point_lines:
            digits = self._read_big_digits(line)
            if digits:
                points = int(digits)
                break
        if points is None:
            for line, text in point_lines:
                ranked = self.engine.score_texts(
                    line, [f"{v}p" for v in range(0, 1501, 5)], lang="zh"
                )
                if ranked and ranked[0][1] > -12.0:
                    m = re.search(r"(\d+)", ranked[0][0])
                    if m:
                        points = int(m.group(1))
                        break
        if points is None:
            joined = " ".join(texts)
            m = _POINTS_RE.search(normalize_digits(joined))
            if m:
                points = int(m.group(1))
        return count, points, texts

    def _read_big_digits(self, line: np.ndarray) -> str | None:
        """Classify the large digits on a judgement points line."""
        h = line.shape[0]
        comps = self.digits.segment(
            line,
            min_h=int(0.70 * h),
            max_h=int(1.05 * h),
            min_w=max(6, int(0.20 * h)),
            max_w=int(0.85 * h),
        )
        if not comps:
            return None
        comps.sort(key=lambda c: c[0])
        # Drop a trailing p: it descends below the digit baseline and is
        # routinely classified as 2 or 0.
        if len(comps) >= 2:
            bottoms = sorted(c[1] + c[3] for c in comps[:-1])
            med = bottoms[len(bottoms) // 2]
            if comps[-1][1] + comps[-1][3] > med + 0.06 * h:
                comps = comps[:-1]
        if not 1 <= len(comps) <= 5:
            return None
        glyphs = [self.digits._prep(line[y : y + hh, x : x + w]) for x, y, w, hh in comps]
        batch = np.stack(glyphs)[:, None]
        logits = self.digits.session.run(None, {self.digits.input_name: batch})[0]
        probs = _softmax(logits)
        return "".join(str(int(i)) for i in probs.argmax(axis=1))

    def _ocr_lines(
        self,
        crop: np.ndarray,
        lang: str,
        *,
        min_height: int = 12,
        threshold: int = 190,
        split_stacked: bool = False,
    ) -> list[str]:
        texts: list[str] = []
        for x1, y1, x2, y2 in self._lines(
            crop, threshold=threshold, min_height=min_height, max_lines=6
        ):
            boxes = [(x1, y1, x2, y2)]
            if split_stacked and (y2 - y1) > 1.6 * min_height:
                boxes = _split_stacked(crop, (x1, y1, x2, y2), threshold)
            for bx1, by1, bx2, by2 in boxes:
                line = crop[by1:by2, bx1:bx2]
                res = self.engine.line(line, lang=lang, pad=3)
                if res.text.strip():
                    texts.append(res.text.strip())
        return texts

    def result_table(
        self,
        frame: np.ndarray,
        roster: Sequence[str] | None = None,
        *,
        fast: bool = False,
    ) -> list[ResultRow]:
        """Read the detailed 8-player result table.

        The table is only on screen if the player opens it after the match; the
        caller is expected to pass a frame from that screen.  When ``roster`` is
        supplied, each raw name is re-scored against the closed set with CTC,
        which is what makes the 16 px table font reliable.
        """
        name_crop, name_off = self._crop(frame, g.RESULT_NAME_COL)
        # The player's own row is dimmed behind a blue highlight, so a lower
        # threshold than the rest of the UI is required (max luma ~130).
        name_lines = [
            box
            for box in self._lines(name_crop, threshold=150, min_height=14, max_lines=12)
            if 14 <= box[3] - box[1] <= 48
        ]
        if len(name_lines) < 6:
            return []
        # Points live on a taller baseline than the name; detect them separately
        # and pair by y.  This also drops the WIN!/LOSE... headers, which have no
        # number beside them.
        points_crop, points_off = self._crop(frame, g.RESULT_POINTS_COL)
        point_lines = [
            box
            for box in self._lines(points_crop, threshold=150, min_height=18, max_lines=12)
            if 20 <= box[3] - box[1] <= 48
        ]
        pairs: list[tuple[tuple[int, int, int, int], tuple[int, int, int, int]]] = []
        for box in name_lines:
            cy = (box[1] + box[3]) / 2
            best = None
            best_dy = 1e9
            for pbox in point_lines:
                dy = abs((pbox[1] + pbox[3]) / 2 - cy)
                if dy < best_dy:
                    best_dy, best = dy, pbox
            if best is not None and best_dy <= 14:
                # A point line is only real if it parses as a number; this drops
                # the WIN!/LOSE... header bars that share the row baseline.
                probe = points_crop[best[1] : best[3], best[0] : best[2]]
                if _first_int(self.engine.line(probe, lang="zh", pad=3).text, 4) is not None:
                    pairs.append((box, best))
        pairs.sort(key=lambda pair: pair[0][1])
        rows: list[ResultRow] = []
        for i, ((x1, y1, x2, y2), (px1, py1, px2, py2)) in enumerate(pairs):
            name_line = name_crop[y1:y2, x1:x2]
            ja = self.engine.line(name_line, lang="ja", pad=3)
            res = ja
            if not res.text.strip():
                res = self.engine.line(name_line, lang="zh", pad=3)
            matched = res.text.strip() or None
            score = res.confidence
            margin = 0.0
            if roster:
                matched, score, margin, _ = self.engine.match_roster(
                    name_line, list(roster), fast=fast
                )
            points_line = points_crop[py1:py2, px1:px2]
            pres = self.engine.line(points_line, lang="zh", pad=3)
            points = _first_int(pres.text, max_digits=4)
            rows.append(
                ResultRow(
                    team=None,
                    name=matched,
                    name_score=score,
                    points=points,
                    raw_name=res.text,
                    raw_points=pres.text,
                    y=name_off[1] + y1,
                    name_margin=margin,
                )
            )
        # The first four rows are the winner, the next four the loser.
        for i, row in enumerate(rows):
            row.team = "win" if i < 4 else "lose"
        return rows

    def banner_id(self, crop: np.ndarray, angles: Sequence[float] = (-12, -10, -8, -6, -4, -2, 0, 2)) -> str | None:
        """Best-effort read of the small ``#1234`` tag on a rotated banner card.

        The tag is only 10-14 px tall on a 1080p capture, the card is rotated in
        3D, and the tag can be white or orange.  We therefore scan the whole
        card, its lower-left quadrant and its bottom strip at several scales and
        rotations, including 180 degrees for upside-down cards, and use the red
        channel as a second view for orange-on-purple tags.  This is an offline
        field: it is not part of the 10 fps path.
        """
        h, w = crop.shape[:2]
        if h < 10 or w < 10:
            return None
        regions = [
            (0, 0, w, h),
            (0, int(0.55 * h), int(0.72 * w), h),
            (0, int(0.74 * h), w, h),
        ]
        best: tuple[float, str] | None = None
        for (x1, y1, x2, y2) in regions:
            sub = crop[y1:y2, x1:x2]
            for scale in (3, 4, 5):
                for ang in (0, -4, -8, -12, 180):
                    for channel in ("gray",):
                        candidate = self._scan_id_region(sub, scale, ang, channel)
                        if candidate is not None and (best is None or candidate[0] > best[0]):
                            best = candidate
        # Orange tags (e.g. #1664 on a purple card) need the red channel.
        for scale in (4, 5):
            for ang in (0, -4, -8, -12):
                candidate = self._scan_id_region(crop, scale, ang, "red")
                if candidate is not None and (best is None or candidate[0] > best[0]):
                    best = candidate
        return best[1] if best else None

    def _scan_id_region(
        self, crop: np.ndarray, scale: int, angle: float, channel: str
    ) -> tuple[float, str] | None:
        if channel == "red":
            sub = crop[:, :, 2]
        else:
            sub = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        up = cv2.resize(sub, None, fx=scale, fy=scale, interpolation=cv2.INTER_LANCZOS4)
        h, w = up.shape[:2]
        if angle:
            m = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
            up = cv2.warpAffine(up, m, (w, h), flags=cv2.INTER_CUBIC, borderValue=0)
        best = None
        for x1, y1, x2, y2 in find_text_lines(up, threshold=145, min_height=18, max_lines=30):
            if not (22 <= y2 - y1 <= 95):
                continue
            res = self.engine.line(up[y1:y2, x1:x2], lang="zh", pad=3)
            m = re.search(r"#?\s*(\d{4,5})", normalize_digits(res.text))
            if not m:
                continue
            score = res.confidence + (0.2 if "#" in res.text else 0.0) + 0.02 * len(m.group(1))
            if best is None or score > best[0]:
                best = (score, "#" + m.group(1))
        return best

    def banner(self, crop: np.ndarray) -> BannerReading:
        """Read a player banner card crop (name + #id)."""
        lines = self._lines(crop, threshold=200, min_height=10, max_lines=8)
        texts: list[str] = []
        confs: list[float] = []
        player_id = None
        for x1, y1, x2, y2 in lines:
            line = crop[y1:y2, x1:x2]
            res = self.engine.line(line, lang="ja", pad=2)
            text = res.text.strip()
            if not text:
                continue
            texts.append(text)
            confs.append(res.confidence)
            m = _PLAYER_ID_RE.search(text)
            if m:
                player_id = m.group(0)
        # Drop the #id / title fragments; the longest kana/Latin line is the name.
        candidates = [t for t in texts if not _PLAYER_ID_RE.fullmatch(t)]
        name = max(candidates, key=len) if candidates else None
        return BannerReading(
            name=name,
            player_id=player_id,
            raw=texts,
            confidence=float(np.mean(confs)) if confs else 0.0,
        )

    def read_fields(
        self,
        frame: np.ndarray,
        fields: Sequence[str] | None = None,
        roster: Sequence[str] | None = None,
        *,
        fast: bool = False,
    ) -> dict:
        """Read several fields from one frame and return JSON-ready values."""
        wanted = list(fields) if fields else ["timer", "respawn", "death", "feed"]
        out: dict = {}
        if "timer" in wanted:
            out["timer"] = asdict(self.timer(frame))
        if "respawn" in wanted:
            out["respawn"] = asdict(self.respawn(frame))
        if "death" in wanted:
            out["death"] = asdict(self.death(frame))
        if "feed" in wanted:
            out["feed"] = [asdict(row) for row in self.killfeed(frame, roster=roster, fast=fast)]
        if "judgement" in wanted:
            out["judgement"] = asdict(self.judgement(frame))
        if "table" in wanted:
            out["result_table"] = [
                asdict(row) for row in self.result_table(frame, roster=roster, fast=fast)
            ]
        return out


import re

_PLAYER_ID_RE = re.compile(r"#\s*\d{3,5}")


def _split_stacked(
    crop: np.ndarray,
    box: tuple[int, int, int, int],
    threshold: int,
) -> list[tuple[int, int, int, int]]:
    """Split a text bbox that contains two vertically touching lines.

    On the judgement bar the ``!`` descender of 完胜 can touch the 500p below it,
    so a row projection returns one 150 px box.  The minimum row density in the
    middle of that box is the real line boundary.
    """
    x1, y1, x2, y2 = box
    gray = cv2.cvtColor(crop[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
    rows = (gray >= threshold).sum(axis=1)
    h = y2 - y1
    lo, hi = int(0.30 * h), int(0.80 * h)
    if hi <= lo:
        return [box]
    cut = lo + int(rows[lo:hi].argmin())
    if rows[cut] > max(2, 0.12 * rows.max()):
        return [box]
    if cut < 8 or h - cut < 8:
        return [box]
    out = []
    for a, b in ((y1, y1 + cut - 1), (y1 + cut + 1, y2)):
        sub = (gray[a - y1 : b - y1 + 1] >= threshold)
        xs = np.flatnonzero(sub.any(axis=0))
        if len(xs) == 0:
            continue
        out.append((x1 + int(xs[0]), a, x1 + int(xs[-1]) + 1, b))
    return out or [box]


def _first_int(text: str, max_digits: int = 5) -> int | None:
    m = re.search(r"(\d{1,%d})" % max_digits, text)
    return int(m.group(1)) if m else None


# ---------------------------------------------------------------------------
# Multi-frame helpers
# ---------------------------------------------------------------------------

def vote_timer(readings: Iterable[TimerReading]) -> TimerReading | None:
    """Mode of valid timer readings; ties prefer the higher confidence."""
    votes: dict[int, tuple[int, float, str]] = {}
    for r in readings:
        if r.seconds is None:
            continue
        count, conf, text = votes.get(r.seconds, (0, 0.0, r.text))
        votes[r.seconds] = (count + 1, conf + r.confidence, text)
    if not votes:
        return None
    seconds, (count, conf, text) = max(
        votes.items(), key=lambda kv: (kv[1][0], kv[1][1])
    )
    return TimerReading(seconds, text, conf / count)


def vote_respawn(readings: Iterable[RespawnReading]) -> RespawnReading | None:
    votes: dict[int, tuple[int, float, str]] = {}
    for r in readings:
        if r.seconds is None:
            continue
        count, conf, text = votes.get(r.seconds, (0, 0.0, r.text))
        votes[r.seconds] = (count + 1, conf + r.confidence, text)
    if not votes:
        return None
    seconds, (count, conf, text) = max(
        votes.items(), key=lambda kv: (kv[1][0], kv[1][1])
    )
    return RespawnReading(seconds, text, conf / count)
