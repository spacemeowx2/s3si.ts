"""CTC text recognisers and text-line utilities for Splatoon 3 UI OCR.

The module deliberately avoids a scene-text detector: every supported field has
a known screen region, and text inside that region is found with a white-pixel
projection.  That keeps the dependency surface to numpy + opencv + onnxruntime
and makes a single field cost one or two small CTC passes.

Models are PP-OCRv3 (Chinese) and PP-OCRv4 (Japanese) recognition heads in ONNX
form, vendored under ``models/``.  PaddleOCR's detection model is *not* needed.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Sequence

import cv2
import numpy as np
import onnxruntime as ort

MODEL_DIR = Path(__file__).resolve().parent / "models"

# CTC heads are trained on a 48 px tall line; wider lines keep their aspect.
REC_HEIGHT = 48
# PP-OCR's recognition window is effectively 320 px; longer lines still work
# because the ONNX graph has a dynamic time axis, but extreme widths lose
# accuracy, so callers should split very wide rows before recognition.
MAX_REC_WIDTH = 1600


@dataclass
class TextResult:
    """One recognised text line."""

    text: str
    confidence: float
    chars: list[tuple[str, float]] = field(default_factory=list)
    box: tuple[int, int, int, int] = (0, 0, 0, 0)

    def __bool__(self) -> bool:
        return bool(self.text.strip())


class CtcRecognizer:
    """A PP-OCR CTC recognition head loaded from ONNX."""

    def __init__(
        self,
        model_path: str | Path,
        dict_path: str | Path,
        providers: Sequence[str] | None = None,
        intra_op_threads: int = 1,
    ) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = intra_op_threads
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(
            str(model_path),
            sess_options=opts,
            providers=list(providers or ["CPUExecutionProvider"]),
        )
        self.input_name = self.session.get_inputs()[0].name
        chars = Path(dict_path).read_text(encoding="utf-8").splitlines()
        # CTC blank at index 0; the models' final class is a space.
        self.chars = ["blank", *chars, " "]

    def recognize(
        self,
        image: np.ndarray,
        *,
        invert: bool = False,
        pad: int = 0,
        max_width: int = MAX_REC_WIDTH,
    ) -> TextResult:
        """Recognise a single text line from a BGR/gray crop.

        ``image`` should contain exactly one text line, tightly cropped.  A few
        pixels of padding help because the model was trained with a margin.
        """
        probs = self.probabilities(image, invert=invert, pad=pad, max_width=max_width)
        if probs is None:
            return TextResult("", 0.0)
        return self._decode(probs)

    def probabilities(
        self,
        image: np.ndarray,
        *,
        invert: bool = False,
        pad: int = 0,
        max_width: int = MAX_REC_WIDTH,
    ) -> np.ndarray | None:
        """Return the per-frame softmax matrix ``[T, C]`` for a line crop."""
        gray = _to_gray(image)
        if invert:
            gray = 255 - gray
        if pad > 0:
            gray = cv2.copyMakeBorder(
                gray, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0
            )
        h, w = gray.shape[:2]
        if h < 2 or w < 2:
            return None
        width = max(1, int(round(REC_HEIGHT * w / h)))
        width = min(width, max_width)
        line = cv2.resize(gray, (width, REC_HEIGHT), interpolation=cv2.INTER_CUBIC)
        line = np.repeat(line[:, :, None], 3, axis=2)
        x = line.astype(np.float32).transpose(2, 0, 1)[None]
        x = (x / 255.0 - 0.5) / 0.5
        out = self.session.run(None, {self.input_name: x})[0]
        return out[0]

    def score(self, image: np.ndarray, text: str, **kwargs) -> float:
        """CTC log-probability of ``text`` given the image.

        This is the closed-set decoder: instead of trusting the argmax path, it
        sums the probability of every alignment of a known candidate string.
        It is far more robust on the 16 px result-table names where a single
        glyph can flip the argmax.
        """
        probs = self.probabilities(image, **kwargs)
        if probs is None or not text:
            return float("-inf")
        indices = [self.char_to_index.get(ch, 0) for ch in text]
        if any(i == 0 for i in indices):
            # A character outside the model's alphabet can never be produced.
            return float("-inf")
        return _ctc_log_prob(probs, indices)

    @property
    def char_to_index(self) -> dict[str, int]:
        cached = getattr(self, "_char_to_index", None)
        if cached is None:
            cached = {}
            for i, ch in enumerate(self.chars):
                cached.setdefault(ch, i)
            self._char_to_index = cached
        return cached

    def _decode(self, probs: np.ndarray) -> TextResult:
        idx = probs.argmax(axis=1)
        conf = probs.max(axis=1)
        chars: list[tuple[str, float]] = []
        prev = -1
        for i, k in enumerate(idx):
            k = int(k)
            if k != 0 and k != prev:
                ch = self.chars[k] if k < len(self.chars) else "?"
                chars.append((ch, float(conf[i])))
            prev = k
        text = "".join(c for c, _ in chars)
        mean = float(np.mean([p for _, p in chars])) if chars else 0.0
        return TextResult(text, mean, chars)


def _rank(rec: "CtcRecognizer", probs: np.ndarray, candidates: Sequence[str]) -> list[tuple[str, float]]:
    indices = []
    for cand in candidates:
        idx = [rec.char_to_index.get(ch, 0) for ch in cand]
        indices.append(idx if all(idx) else None)
    # Equal-length grammars (timer m:ss, respawn countdown) can be scored in a
    # single batched CTC pass instead of one Python loop per candidate.
    supported = [(c, idx) for c, idx in zip(candidates, indices) if idx is not None]
    if supported and len({len(idx) for _, idx in supported}) == 1:
        batch_scores = _ctc_log_probs_batch(probs, [idx for _, idx in supported])
        score_map = {c: float(s) for (c, _), s in zip(supported, batch_scores)}
    else:
        score_map = {}
        for c, idx in supported:
            score_map[c] = _ctc_log_prob(probs, idx)
    scored = [(c, score_map.get(c, float("-inf"))) for c in candidates]
    scored.sort(key=lambda item: item[1], reverse=True)
    return scored


def _ctc_log_probs_batch(probs: np.ndarray, labels_list: list[list[int]]) -> np.ndarray:
    """CTC log-probability for many equal-length label sequences at once."""
    T = probs.shape[0]
    n = len(labels_list)
    L = len(labels_list[0])
    if T < L:
        return np.full(n, float("-inf"))
    labels = np.asarray(labels_list, dtype=np.int64)
    S = 2 * L + 1
    ext = np.zeros((n, S), dtype=np.int64)
    ext[:, 1::2] = labels
    ext[:, 2::2] = 0
    skip = np.zeros((n, S), dtype=bool)
    for s in range(2, S):
        skip[:, s] = (ext[:, s] == 0) | (ext[:, s] == ext[:, s - 2])
    logp = np.log(np.maximum(probs, 1e-12))
    alpha = np.full((n, S), float("-inf"))
    alpha[:, 0] = logp[0, 0]
    alpha[:, 1] = logp[0, ext[:, 1]]
    for t in range(1, T):
        a = alpha
        b = np.full_like(alpha, float("-inf"))
        b[:, 1:] = alpha[:, :-1]
        c = np.full_like(alpha, float("-inf"))
        c[:, 2:] = alpha[:, :-2]
        c[skip] = float("-inf")
        alpha = np.logaddexp(np.logaddexp(a, b), c) + logp[t][ext]
    return np.logaddexp(alpha[:, -1], alpha[:, -2])


def _ctc_log_prob(probs: np.ndarray, labels: list[int]) -> float:
    """Log P(labels | probs) with CTC, in log space."""
    T = probs.shape[0]
    L = len(labels)
    if T < L:
        return float("-inf")
    logp = np.log(np.maximum(probs, 1e-12))
    # blank, l1, blank, l2, ..., blank
    ext = [0]
    for lab in labels:
        ext.append(lab)
        ext.append(0)
    S = len(ext)
    neg = float("-inf")
    alpha = np.full(S, neg, dtype=np.float64)
    alpha[0] = logp[0, 0]
    if S > 1:
        alpha[1] = logp[0, ext[1]]
    for t in range(1, T):
        nxt = np.full(S, neg, dtype=np.float64)
        prev = alpha
        for s in range(S):
            best = prev[s]
            if s >= 1:
                best = np.logaddexp(best, prev[s - 1])
            if s >= 2 and ext[s] != 0 and ext[s] != ext[s - 2]:
                best = np.logaddexp(best, prev[s - 2])
            nxt[s] = best + logp[t, ext[s]]
        alpha = nxt
    end = alpha[S - 1]
    if S > 1:
        end = np.logaddexp(end, alpha[S - 2])
    return float(end)


def _to_gray(image: np.ndarray) -> np.ndarray:
    if image.ndim == 2:
        return image
    if image.shape[2] == 4:
        return cv2.cvtColor(image, cv2.COLOR_BGRA2GRAY)
    return cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)


def white_mask(image: np.ndarray, threshold: int = 190) -> np.ndarray:
    """Boolean mask of near-white pixels (the game draws UI text in white)."""
    return _to_gray(image) >= threshold


def find_text_lines(
    image: np.ndarray,
    *,
    threshold: int = 190,
    min_row_pixels: int = 3,
    merge_gap: int = 4,
    min_height: int = 8,
    max_lines: int = 8,
) -> list[tuple[int, int, int, int]]:
    """Find white text lines in a crop, returning ``(x1, y1, x2, y2)`` boxes.

    The algorithm is a row projection: rows containing white pixels form runs,
    nearby runs are merged (accents/outlines), and each line's horizontal extent
    comes from its own white pixels.  It is intentionally simple and works well
    for the flat, high-contrast UI text this module targets.
    """
    mask = white_mask(image, threshold)
    rows = mask.sum(axis=1)
    active = rows >= min_row_pixels
    runs: list[list[int]] = []
    start = None
    for y, on in enumerate(active):
        if on and start is None:
            start = y
        elif not on and start is not None:
            runs.append([start, y - 1])
            start = None
    if start is not None:
        runs.append([start, len(active) - 1])

    merged: list[list[int]] = []
    for run in runs:
        if merged and run[0] - merged[-1][1] <= merge_gap:
            merged[-1][1] = run[1]
        else:
            merged.append(run)

    lines: list[tuple[int, int, int, int]] = []
    for y1, y2 in merged:
        if y2 - y1 + 1 < min_height:
            continue
        cols = mask[y1 : y2 + 1].sum(axis=0)
        xs = np.flatnonzero(cols > 0)
        if len(xs) == 0:
            continue
        lines.append((int(xs[0]), int(y1), int(xs[-1]) + 1, int(y2) + 1))
        if len(lines) >= max_lines:
            break
    return lines


def split_columns(
    image: np.ndarray,
    *,
    threshold: int = 190,
    gap: int = 12,
    min_width: int = 8,
) -> list[tuple[int, int]]:
    """Split a text line into glyph/word column runs.

    Used to isolate the countdown digits or the prefix of the kill feed.  Runs
    narrower than ``gap`` are merged, so CJK glyphs stay separate but a word
    with tight kerning does not fragment.
    """
    mask = white_mask(image, threshold)
    cols = mask.sum(axis=0) > 0
    runs: list[list[int]] = []
    start = None
    for x, on in enumerate(cols):
        if on and start is None:
            start = x
        elif not on and start is not None:
            runs.append([start, x - 1])
            start = None
    if start is not None:
        runs.append([start, len(cols) - 1])
    merged: list[list[int]] = []
    for run in runs:
        if merged and run[0] - merged[-1][1] <= gap:
            merged[-1][1] = run[1]
        else:
            merged.append(run)
    return [(a, b) for a, b in merged if b - a + 1 >= min_width]


class OcrEngine:
    """Chinese and Japanese recognition heads behind one small facade."""

    def __init__(
        self,
        model_dir: str | Path | None = None,
        providers: Sequence[str] | None = None,
    ) -> None:
        root = Path(model_dir) if model_dir else MODEL_DIR
        v5_model = root / "ch_PP-OCRv5_rec_mobile_infer.onnx"
        v5_dict = root / "ppocrv5_dict.txt"
        if v5_model.exists() and v5_dict.exists():
            shared = CtcRecognizer(v5_model, v5_dict, providers=providers)
            self.zh = shared
            self.ja = shared
        else:
            self.zh = CtcRecognizer(
                root / "ch_PP-OCRv3_rec.onnx",
                root / "ch_dict.txt",
                providers=providers,
            )
            self.ja = CtcRecognizer(
                root / "japan_PP-OCRv4_rec.onnx",
                root / "japan_dict.txt",
                providers=providers,
            )

    def line(
        self,
        image: np.ndarray,
        *,
        lang: str = "zh",
        invert: bool = False,
        pad: int = 2,
    ) -> TextResult:
        rec = self.zh if lang == "zh" else self.ja
        return rec.recognize(image, invert=invert, pad=pad)

    def score_candidates(
        self,
        image: np.ndarray,
        candidates: Sequence[str],
        *,
        lang: str = "ja",
        pad: int = 2,
    ) -> list[tuple[str, float]]:
        """Rank a closed set by CTC log-probability, best first."""
        rec = self.ja if lang == "ja" else self.zh
        probs = rec.probabilities(image, pad=pad)
        if probs is None:
            return []
        return _rank(rec, probs, candidates)

    def score_texts(
        self,
        image: np.ndarray,
        candidates: Sequence[str],
        *,
        lang: str = "zh",
        pad: int = 3,
    ) -> list[tuple[str, float]]:
        """Score complete line strings (grammar-constrained decoding)."""
        rec = self.zh if lang == "zh" else self.ja
        probs = rec.probabilities(image, pad=pad)
        if probs is None:
            return []
        return _rank(rec, probs, candidates)

    def match_roster(
        self,
        image: np.ndarray,
        candidates: Sequence[str],
        *,
        fast: bool = False,
        pad: int = 2,
    ) -> tuple[str | None, float, float, dict[str, float]]:
        """Closed-set match using an ensemble of recognisers and binarisations.

        Returns ``(best, best_score, margin, totals)``.  ``fast`` uses only the
        v4 head on the raw crop (one ONNX pass per candidate), suitable for the
        live 10 fps path; the default fuses v3+v4 over four preprocessings and
        is meant for offline evaluation and hard frames.
        """
        import cv2

        variants: list[np.ndarray] = [image]
        gray = _to_gray(image)
        variants.append(cv2.threshold(gray, 120, 255, cv2.THRESH_BINARY)[1])
        if not fast:
            variants.append(255 - gray)
            up = cv2.resize(gray, None, fx=2, fy=2, interpolation=cv2.INTER_LANCZOS4)
            variants.append(up)

        models = [self.ja]
        if not fast:
            models.append(self.ja_v3)

        totals = {c: 0.0 for c in candidates}
        neg = -1e4
        for rec in models:
            for variant in variants:
                probs = rec.probabilities(variant, pad=pad)
                if probs is None:
                    continue
                ranked = _rank(rec, probs, candidates)
                if not ranked:
                    continue
                top_score = ranked[0][1]
                for cand, score in ranked:
                    totals[cand] += (score - top_score) if score > neg else neg
        ranked = sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
        if not ranked:
            return None, 0.0, 0.0, totals
        best, best_score = ranked[0]
        runner = ranked[1][1] if len(ranked) > 1 else float("-inf")
        return best, best_score, best_score - runner, totals

    @property
    def ja_v3(self) -> CtcRecognizer:
        if getattr(self, "_ja_v3", None) is None:
            v3_model = MODEL_DIR / "japan_PP-OCRv3_rec.onnx"
            if not v3_model.exists():
                self._ja_v3 = self.ja
            else:
                self._ja_v3 = CtcRecognizer(
                    v3_model,
                    MODEL_DIR / "japan_v3_dict.txt",
                    providers=self.ja.session.get_providers(),
                )
        return self._ja_v3
