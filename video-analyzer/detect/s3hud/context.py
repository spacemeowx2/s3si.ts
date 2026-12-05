"""Screen-context classifier for temporal observation schema v1.

One 1920x1080 (or 1280x720) frame in, five context signals out:

    map_open, finish_banner, result_screen, menu, hud

The underlying model is a 6-class MobileNetV3-Large over the whole 16:9 frame:
``hud, map_open, finish_banner, result_screen, menu, other``.  ``other`` means
"confidently none of the five" (intro, black/fade, transition); it is not an
abstention.  A low maximum softmax probability is the abstention: all five
signals are returned as ``None`` (unknown), never as a confident ``false``.

``hud`` is true for the ``hud`` and ``finish_banner`` classes.  It is false for
``map_open`` because the X-map covers the top HUD.  This is the same convention
as ``temporal/schema.py``.

Example::

    from s3hud.context import ContextClassifier

    ctx = ContextClassifier("video-analyzer/detect/models/context_mnv3l_512.onnx")
    out = ctx.predict(frame, t=157.0)
    out["signals"]  # {"map_open": False, ..., "hud": True}
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable

import cv2
import numpy as np

CLASSES = ["hud", "map_open", "finish_banner", "result_screen", "menu", "other"]
SIZE = (512, 288)  # w, h
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
SIGNAL_NAMES = ("map_open", "finish_banner", "result_screen", "menu", "hud")


def preprocess(frame: np.ndarray) -> np.ndarray:
    """BGR uint8 frame -> NCHW float32 blob."""
    img = cv2.resize(frame, SIZE, interpolation=cv2.INTER_AREA)
    x = cv2.cvtColor(img, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    x = (x - MEAN) / STD
    return x.transpose(2, 0, 1)[None]


def signals_from_class(cls: str) -> dict[str, bool]:
    """Deterministic mapping from the 6-way class to the 5 schema signals."""
    return {
        "map_open": cls == "map_open",
        "finish_banner": cls == "finish_banner",
        "result_screen": cls == "result_screen",
        "menu": cls == "menu",
        "hud": cls in ("hud", "finish_banner"),
    }


class ContextClassifier:
    def __init__(self, weights: str | Path, threshold: float | None = None,
                 providers: Iterable[str] | None = None) -> None:
        import onnxruntime as ort

        self.weights = str(weights)
        avail = ort.get_available_providers()
        if providers is None:
            providers = ["CPUExecutionProvider"]
        self.providers = [p for p in providers if p in avail] or ["CPUExecutionProvider"]
        self.session = ort.InferenceSession(self.weights, providers=self.providers)
        self.input_name = self.session.get_inputs()[0].name
        self.thresholds = {cls: 0.5 for cls in CLASSES}
        self.thresholds["other"] = 0.90
        if threshold is not None:
            self.thresholds = {cls: float(threshold) for cls in CLASSES}
        else:
            small_calib = Path(weights).with_name("context_small_calibration.json")
            calib = (
                small_calib
                if "mnv3s" in Path(weights).name and small_calib.exists()
                else Path(weights).with_name("context_calibration.json")
            )
            if calib.exists():
                payload = json.loads(calib.read_text(encoding="utf-8"))
                if isinstance(payload.get("thresholds"), dict):
                    for cls in CLASSES:
                        if cls in payload["thresholds"]:
                            self.thresholds[cls] = float(payload["thresholds"][cls])
                elif "threshold" in payload:
                    self.thresholds = {cls: float(payload["threshold"])
                                       for cls in CLASSES}
        self.threshold = max(self.thresholds.values())

    def probabilities(self, frame: np.ndarray) -> dict[str, float]:
        logits = self.session.run(None, {self.input_name: preprocess(frame)})[0][0]
        z = logits - logits.max()
        p = np.exp(z) / np.exp(z).sum()
        return {cls: float(p[i]) for i, cls in enumerate(CLASSES)}

    def predict(self, frame: np.ndarray, t: float | None = None) -> dict:
        probs = self.probabilities(frame)
        cls = max(probs, key=probs.get)
        conf = probs[cls]
        if cls == "other" or conf < self.thresholds.get(cls, 0.5):
            return {
                "t": t,
                "class": "unknown",
                "confidence": conf,
                "unknown": True,
                "signals": {name: None for name in SIGNAL_NAMES},
                "probabilities": probs,
            }
        return {
            "t": t,
            "class": cls,
            "confidence": conf,
            "unknown": False,
            "signals": signals_from_class(cls),
            "probabilities": probs,
        }
