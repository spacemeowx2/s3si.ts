"""Temporal event fusion for Splatoon 3.

Public API is intentionally small:

``FrameObservation`` / ``read_jsonl``
    The detector-agnostic observation contract.
``MatchAnnotation`` / ``render_sequence``
    Hand-verified labels and the observation renderer used for training/eval.
``HMMParams`` / ``fit_from_sequences``
    Learned transition and emission tables.
``OnlineFusion`` / ``decode``
    Causal decoding into sessions, death episodes and kill-feed events.

See ``docs/temporal-eval.md`` for the contract the live pipeline must satisfy.
"""

from .annotation import (
    DeathEvent,
    KillEvent,
    MatchAnnotation,
    OverlayReading,
    Segment,
    Window,
)
from .fusion import (
    EpisodeInfo,
    KillInfo,
    OnlineFusion,
    Prediction,
    SessionInfo,
    decode,
)
from .hmm import HMMParams, LabeledSequence, STATES, fit_from_sequences
from .render import NoiseConfig, render_labels, render_sequence
from .schema import (
    BoolSignal,
    CountdownSignal,
    FeedSignal,
    FrameObservation,
    OverlaySignal,
    TimerSignal,
    read_jsonl,
    write_jsonl,
)

__all__ = [
    "BoolSignal",
    "CountdownSignal",
    "DeathEvent",
    "EpisodeInfo",
    "FeedSignal",
    "FrameObservation",
    "HMMParams",
    "KillEvent",
    "KillInfo",
    "LabeledSequence",
    "MatchAnnotation",
    "NoiseConfig",
    "OnlineFusion",
    "OverlayReading",
    "OverlaySignal",
    "Prediction",
    "STATES",
    "Segment",
    "SessionInfo",
    "TimerSignal",
    "Window",
    "decode",
    "fit_from_sequences",
    "read_jsonl",
    "render_labels",
    "render_sequence",
    "write_jsonl",
]
