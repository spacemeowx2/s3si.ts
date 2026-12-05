"""Tiny ONNX digit classifier for the game's HUD numerals.

PP-OCR's generic heads read the stylised 7 as 1 and 8 as 0.  This classifier is
trained on glyphs from the actual game font (see tools/build_digits.py and
tools/train_digits.py), segments digits with connected components, and is used
only for the timer and respawn countdown.  The ONNX file is 3.5 KB and a line
costs one batched inference.
"""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

MODEL = Path(__file__).resolve().parent / "models" / "timer_digits.onnx"


class DigitReader:
    def __init__(self, model_path: str | Path | None = None) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.session = ort.InferenceSession(
            str(model_path or MODEL),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        self.input_name = self.session.get_inputs()[0].name

    @staticmethod
    def segment(line: np.ndarray, *, min_h: int = 28, max_h: int = 44, min_w: int = 8, max_w: int = 24) -> list[tuple[int, int, int, int]]:
        """Return digit-sized connected components, left to right."""
        if line.size == 0:
            return []
        gray = line if line.ndim == 2 else cv2.cvtColor(line, cv2.COLOR_BGR2GRAY)
        if line.ndim == 3:
            b, g, r = cv2.split(line)
            # White text is high in all channels; the bright yellow respawn
            # banner is low in blue, so a grayscale threshold would merge the
            # background into one giant component.
            mask = ((b >= 165) & (g >= 165) & (r >= 165)).astype(np.uint8)
        else:
            mask = (gray >= 190).astype(np.uint8)
        n, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
        comps = []
        for i in range(1, n):
            x, y, w, h, area = stats[i]
            if min_h <= h <= max_h and min_w <= w <= max_w and area >= max(70, 0.18 * w * h):
                comps.append((int(x), int(y), int(w), int(h)))
        comps.sort(key=lambda b: b[0])
        return comps

    @staticmethod
    def _prep(glyph: np.ndarray) -> np.ndarray:
        h, w = glyph.shape[:2]
        side = max(h, w) + 6
        canvas = np.zeros((side, side, 3), np.uint8) if glyph.ndim == 3 else np.zeros((side, side), np.uint8)
        oy, ox = (side - h) // 2, (side - w) // 2
        canvas[oy : oy + h, ox : ox + w] = glyph
        if canvas.ndim == 3:
            canvas = cv2.cvtColor(canvas, cv2.COLOR_BGR2GRAY)
        canvas = cv2.resize(canvas, (32, 32), interpolation=cv2.INTER_AREA)
        return canvas.astype(np.float32) / 255.0

    def read(self, line: np.ndarray, count: int | None = None) -> tuple[str, float] | None:
        """Read the digits in a line.  Returns ``(digits, min_confidence)``."""
        comps = self.segment(line)
        if count is not None:
            if len(comps) != count:
                return None
        elif not (1 <= len(comps) <= 3):
            return None
        glyphs = []
        for x, y, w, h in comps:
            glyphs.append(self._prep(line[y : y + h, x : x + w]))
        batch = np.stack(glyphs)[:, None]
        logits = self.session.run(None, {self.input_name: batch})[0]
        probs = _softmax(logits)
        idx = probs.argmax(axis=1)
        conf = probs.max(axis=1)
        return "".join(str(int(i)) for i in idx), float(conf.min())

    def read_countdown(self, line: np.ndarray) -> tuple[str, float] | None:
        """Read the 1-2 digit respawn countdown from its text line.

        The line is ``离复活还剩0X秒``; the two digits are the last narrow,
        full-height components before the wide ``秒`` glyph.  Chinese strokes
        are rejected by the width/height gates.
        """
        if line.size == 0:
            return None
        h = line.shape[0]
        comps = self.segment(
            line,
            min_h=int(0.45 * h),
            max_h=int(1.02 * h),
            min_w=max(6, int(0.12 * h)),
            max_w=int(0.78 * h),
        )
        comps = [c for c in comps if c[3] >= 0.48 * h]
        if len(comps) < 1:
            return None
        # Prefer a pair of adjacent components with similar heights.
        pair = None
        for i in range(len(comps) - 1, 0, -1):
            a, b = comps[i - 1], comps[i]
            gap = b[0] - (a[0] + a[2])
            if gap <= 0.35 * h and abs(a[3] - b[3]) <= 0.22 * h:
                pair = (a, b)
                break
        chosen = list(pair) if pair else [comps[-1]]
        glyphs = [self._prep(line[y : y + hh, x : x + w]) for x, y, w, hh in chosen]
        batch = np.stack(glyphs)[:, None]
        logits = self.session.run(None, {self.input_name: batch})[0]
        probs = _softmax(logits)
        idx = probs.argmax(axis=1)
        conf = probs.max(axis=1)
        return "".join(str(int(i)) for i in idx), float(conf.min())


def _softmax(x: np.ndarray) -> np.ndarray:
    x = x - x.max(axis=1, keepdims=True)
    e = np.exp(x)
    return e / e.sum(axis=1, keepdims=True)
