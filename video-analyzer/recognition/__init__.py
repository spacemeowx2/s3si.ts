"""Reusable Splatoon 3 UI OCR.

The public entry point is :class:`SplatoonOCR`.  It reads the battle timer,
respawn countdown, death message, kill feed, result judgement and detailed
result table from a 1920x1080 frame without any legacy scene/ROI model.
"""

from .api import (
    BannerReading,
    KillFeedRow,
    ResultRow,
    SplatoonOCR,
    vote_respawn,
    vote_timer,
)
from .parsing import (
    DeathReading,
    JudgementReading,
    RespawnReading,
    TimerReading,
    match_name,
    name_similarity,
    normalize_name,
    parse_death,
    parse_judgement,
    parse_respawn,
    parse_timer,
    vote_names,
)
from .video import VideoInfo, iter_frames, probe, read_frame

__all__ = [
    "SplatoonOCR",
    "KillFeedRow",
    "ResultRow",
    "BannerReading",
    "TimerReading",
    "RespawnReading",
    "DeathReading",
    "JudgementReading",
    "parse_timer",
    "parse_respawn",
    "parse_death",
    "parse_judgement",
    "match_name",
    "name_similarity",
    "normalize_name",
    "vote_names",
    "vote_timer",
    "vote_respawn",
    "read_frame",
    "iter_frames",
    "probe",
    "VideoInfo",
]
