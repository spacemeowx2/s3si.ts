"""Quantisation of :mod:`temporal.schema` frames into discrete features.

The HMM is a generative model over a small, fixed alphabet, so continuous
signals are bucketed here.  These buckets are a *representation* choice, not a
decision rule: no bucket decides a state on its own, and retraining is required
if the bins change (the bins are stored in the model file).

The two stateful encodings are deliberate:

``overlay``
    The external overlay's counters are compared with the previous *observed*
    reading.  A decrease is encoded as ``reset``.  This keeps the 173.8 s
    artifact observable without hard-coding what a reset means.

``feed``
    The schema carries one row per frame; persistent rows are de-duplicated
    later by the fusion layer, not here.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .schema import FrameObservation

TIMER_HIGH_S = 60.0
TIMER_MID_S = 15.0
COUNTDOWN_HIGH_S = 3.0

FEATURE_VALUES: dict[str, tuple[str, ...]] = {
    "timer": ("absent", "high", "mid", "low", "zero", "unknown"),
    "map": ("closed", "open", "unknown"),
    "death_banner": ("none", "visible", "unknown"),
    "respawn": ("none", "high", "low", "unknown"),
    "finish": ("no", "yes", "unknown"),
    "result": ("no", "yes", "unknown"),
    "hud": ("yes", "no", "unknown"),
    "menu": ("yes", "no", "unknown"),
    "feed": ("none", "kill", "assist", "death", "unknown"),
    "overlay": ("hidden", "steady", "increase", "reset", "unknown"),
}
FEATURE_ORDER: tuple[str, ...] = tuple(FEATURE_VALUES)
UNKNOWN = "unknown"


def _bool(value: bool | None) -> str:
    if value is None:
        return UNKNOWN
    return "yes" if value else "no"


def encode_timer(frame: FrameObservation) -> str:
    signal = frame.timer
    if signal is None:
        return UNKNOWN
    if not signal.visible:
        return "absent"
    if signal.seconds is None:
        return UNKNOWN
    seconds = signal.seconds
    if seconds > TIMER_HIGH_S:
        return "high"
    if seconds > TIMER_MID_S:
        return "mid"
    if seconds > 0:
        return "low"
    return "zero"


def encode_respawn(frame: FrameObservation) -> str:
    signal = frame.respawn
    if signal is None:
        return UNKNOWN
    if not signal.visible:
        return "none"
    if signal.seconds is None:
        return UNKNOWN
    return "high" if signal.seconds >= COUNTDOWN_HIGH_S else "low"


def encode_feed(frame: FrameObservation) -> str:
    signal = frame.feed
    if signal is None:
        return UNKNOWN
    marker = signal.marker
    if marker is None:
        return "none"
    if marker in ("kill", "assist", "death"):
        return marker
    return "none"


@dataclass
class FeatureEncoder:
    """Stateful per-sequence encoder (only the overlay comparison is stateful)."""

    last_overlay: tuple[int, int] | None = None
    last_features: dict[str, str] = field(default_factory=dict)

    def reset(self) -> None:
        self.last_overlay = None
        self.last_features = {}

    def encode(self, frame: FrameObservation) -> dict[str, str]:
        features = {
            "timer": encode_timer(frame),
            "map": "unknown"
            if frame.map is None
            else ("open" if frame.map.visible else "closed"),
            "death_banner": "unknown"
            if frame.death_banner is None
            else ("visible" if frame.death_banner.visible else "none"),
            "respawn": encode_respawn(frame),
            "finish": "unknown"
            if frame.finish_banner is None
            else ("yes" if frame.finish_banner.visible else "no"),
            "result": "unknown"
            if frame.result_screen is None
            else ("yes" if frame.result_screen.visible else "no"),
            "hud": "unknown"
            if frame.hud is None
            else ("yes" if frame.hud.visible else "no"),
            "menu": "unknown"
            if frame.menu is None
            else ("yes" if frame.menu.visible else "no"),
            "feed": encode_feed(frame),
            "overlay": self._encode_overlay(frame),
        }
        self.last_features = features
        return features

    def _encode_overlay(self, frame: FrameObservation) -> str:
        signal = frame.overlay
        if signal is None:
            return UNKNOWN
        if not signal.visible:
            return "hidden"
        if signal.kills is None or signal.deaths is None:
            return UNKNOWN
        current = (int(signal.kills), int(signal.deaths))
        previous = self.last_overlay
        self.last_overlay = current
        if previous is None:
            return "steady"
        before = previous[0] + previous[1]
        after = current[0] + current[1]
        if after < before:
            return "reset"
        if after > before:
            return "increase"
        return "steady"


def encode_sequence(frames: list[FrameObservation]) -> list[dict[str, str]]:
    encoder = FeatureEncoder()
    return [encoder.encode(frame) for frame in frames]


def index_features(features: dict[str, str]) -> dict[str, int]:
    """Map feature strings to their alphabet index (used by tests/debugging)."""

    out: dict[str, int] = {}
    for name, value in features.items():
        alphabet = FEATURE_VALUES[name]
        try:
            out[name] = alphabet.index(value)
        except ValueError as exc:
            raise ValueError(f"{name}={value!r} not in {alphabet}") from exc
    return out
