"""Thin OpenCV video helpers used by the OCR CLI and gold-set tools."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

import cv2
import numpy as np


@dataclass
class VideoInfo:
    path: str
    width: int
    height: int
    fps: float
    frames: int

    @property
    def duration(self) -> float:
        return self.frames / self.fps if self.fps else 0.0


def probe(path: str | Path) -> VideoInfo:
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        raise RuntimeError(f"cannot open video: {path}")
    try:
        return VideoInfo(
            path=str(path),
            width=int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)),
            height=int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)),
            fps=float(cap.get(cv2.CAP_PROP_FPS)) or 60.0,
            frames=int(cap.get(cv2.CAP_PROP_FRAME_COUNT)),
        )
    finally:
        cap.release()


def read_frame(path: str | Path, t: float) -> np.ndarray:
    """Read the frame nearest ``t`` seconds."""
    info = probe(path)
    cap = cv2.VideoCapture(str(path))
    try:
        cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, int(round(t * info.fps))))
        ok, frame = cap.read()
        if not ok:
            raise RuntimeError(f"cannot read frame at {t}s from {path}")
        return frame
    finally:
        cap.release()


def iter_frames(
    path: str | Path,
    start: float = 0.0,
    end: float | None = None,
    fps: float = 1.0,
) -> Iterator[tuple[float, np.ndarray]]:
    """Yield ``(t, frame)`` samples at ``fps`` between ``start`` and ``end``."""
    info = probe(path)
    if end is None:
        end = info.duration
    start = max(0.0, start)
    end = min(end, info.duration)
    if end <= start:
        return
    step = max(1, int(round(info.fps / fps)))
    first = max(0, int(round(start * info.fps)))
    last = min(info.frames - 1, int(round(end * info.fps)))
    cap = cv2.VideoCapture(str(path))
    try:
        cap.set(cv2.CAP_PROP_POS_FRAMES, first)
        idx = first
        # ``set`` can land on an earlier keyframe on some containers; skip until
        # the requested frame so the reported timestamp is honest.
        while idx < first:
            if not cap.grab():
                return
            idx += 1
        while idx <= last:
            if idx % step == 0:
                ok, frame = cap.retrieve()
                if not ok:
                    return
                yield idx / info.fps, frame
            if not cap.grab():
                return
            idx += 1
    finally:
        cap.release()
