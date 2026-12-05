"""Detector-agnostic observation schema for online battle-event fusion.

The schema is deliberately boring: every field is something a cheap per-frame
module can answer, and every field is optional.  A missing field means "the
detector did not report"; that is different from the detector reporting
``false``.  The fusion model encodes those two cases as distinct categories
(``unknown`` vs the actual value) because abstention is itself informative.

Timestamps are seconds from the start of the recording.  The default rate is
10 Hz, so a frame carries ``t = 0.0, 0.1, 0.2, ...``.

JSON form (one object per frame, JSONL on disk or stdin)::

    {"t": 64.0,
     "timer": {"visible": true, "seconds": 300, "confidence": 0.97},
     "map": false,
     "death_banner": false,
     "respawn": null,
     "finish_banner": false,
     "result_screen": false,
     "hud": true,
     "menu": false,
     "feed": {"marker": "kill", "victim": "Cardinal", "event_id": "k7"},
     "overlay": {"kills": 7, "deaths": 6}}

Accepted shorthands
-------------------
* A boolean may stand in for a boolean signal: ``"map": true`` means the map
  is open.  ``null`` means unknown.
* ``{"seconds": 287}`` means the timer / respawn countdown is visible.
* ``{"kills": 7, "deaths": 6}`` means the external overlay is visible.
* ``"feed": {"marker": "kill"}`` is enough; victim / event_id are optional.

Field meaning
-------------
``timer``
    Battle timer OCR.  ``seconds`` is the remaining time parsed from the
    in-game clock.  The clock is frozen at 300 s during the spawn countdown and
    disappears during the X-map, the Finish banner and overtime.
``map``
    The full-screen X-map (or the spawn map) is open.  ``visible`` is overloaded
    as "open" for compatibility with the other boolean signals.
``death_banner``
    The centre-screen ``...而阵亡!`` banner is visible.  It is covered by the
    X-map, in which case the detector should report ``null``.
``respawn``
    Bottom-right ``离复活还剩 N 秒`` countdown.  It draws above the X-map, so it
    remains visible while ``death_banner`` is occluded.
``finish_banner``
    The yellow ``Finish!`` tape banner.
``result_screen``
    Any post-battle result screen: turf map reveal, ``LOSE.../WIN!`` splash,
    scoreboard, XP/gear screen.
``hud``
    The in-battle HUD is visible (top icons / timer plate / special gauge).
    This is the cheapest "we are in a match" signal and it is *not* the old
    scene classifier: it says nothing about which phase the battle is in.
``menu``
    A lobby/menu screen is visible.  Optional.  It is the only signal used to
    close a session, so a scene classifier or a cheap menu detector can provide
    it without affecting the in-battle decisions.
``feed``
    The bottom kill-feed row currently on screen.  One row per frame; the
    fusion layer turns row onsets into events and de-duplicates persistent rows.
``overlay``
    The external OBS overlay's cumulative K/D counters, when they are burnt into
    the frame.  Used only as an auxiliary observation; counter resets are a
    known artifact of the legacy pipeline and are explicitly *not* a session
    boundary.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Iterator, Mapping


class ObservationError(ValueError):
    """A frame or signal does not match the schema."""


FEED_MARKERS = ("kill", "assist", "death", "other")
BOOL_SIGNALS = (
    "map",
    "death_banner",
    "finish_banner",
    "result_screen",
    "hud",
    "menu",
)
SIGNAL_NAMES = (
    "timer",
    "map",
    "death_banner",
    "respawn",
    "finish_banner",
    "result_screen",
    "hud",
    "menu",
    "feed",
    "overlay",
)


def _confidence(value: Any, where: str) -> float:
    if value is None:
        return 1.0
    try:
        conf = float(value)
    except (TypeError, ValueError) as exc:
        raise ObservationError(f"{where}.confidence must be a number") from exc
    if not 0.0 <= conf <= 1.0:
        raise ObservationError(f"{where}.confidence must be in [0, 1]")
    return conf


def _number(value: Any, where: str) -> float:
    if isinstance(value, bool):
        raise ObservationError(f"{where} must be a number, not a boolean")
    try:
        return float(value)
    except (TypeError, ValueError) as exc:
        raise ObservationError(f"{where} must be a number") from exc


@dataclass(frozen=True)
class TimerSignal:
    """Remaining battle time as read by OCR."""

    visible: bool = True
    seconds: float | None = None
    confidence: float = 1.0

    def __post_init__(self) -> None:
        if self.visible and self.seconds is None:
            # A visible timer without a value is still useful (it proves the
            # battle HUD is up) but the encoder will treat it as unknown.
            object.__setattr__(self, "seconds", None)
        if self.seconds is not None and not 0 <= self.seconds <= 3600:
            raise ObservationError("timer.seconds outside [0, 3600]")

    @classmethod
    def from_json(cls, raw: Any, where: str = "timer") -> "TimerSignal | None":
        if raw is None:
            return None
        if isinstance(raw, bool):
            return cls(visible=raw)
        if isinstance(raw, (int, float)):
            return cls(visible=True, seconds=float(raw))
        if not isinstance(raw, Mapping):
            raise ObservationError(f"{where} must be an object, boolean or null")
        visible = bool(raw.get("visible", True))
        seconds = raw.get("seconds")
        if seconds is not None:
            seconds = _number(seconds, f"{where}.seconds")
        return cls(
            visible=visible,
            seconds=seconds,
            confidence=_confidence(raw.get("confidence"), where),
        )

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"visible": self.visible}
        if self.seconds is not None:
            out["seconds"] = self.seconds
        out["confidence"] = self.confidence
        return out


@dataclass(frozen=True)
class BoolSignal:
    """A boolean UI fact.  ``visible`` means present/open/true."""

    visible: bool
    confidence: float = 1.0

    @classmethod
    def from_json(cls, raw: Any, where: str) -> "BoolSignal | None":
        if raw is None:
            return None
        if isinstance(raw, bool):
            return cls(visible=raw)
        if not isinstance(raw, Mapping):
            raise ObservationError(f"{where} must be an object, boolean or null")
        if "visible" not in raw:
            raise ObservationError(f"{where}.visible is required")
        return cls(
            visible=bool(raw["visible"]),
            confidence=_confidence(raw.get("confidence"), where),
        )

    def to_json(self) -> dict[str, Any]:
        return {"visible": self.visible, "confidence": self.confidence}


@dataclass(frozen=True)
class CountdownSignal:
    """Respawn countdown in seconds (``离复活还剩 04 秒``)."""

    visible: bool = True
    seconds: float | None = None
    confidence: float = 1.0

    def __post_init__(self) -> None:
        if self.seconds is not None and not 0 <= self.seconds <= 120:
            raise ObservationError("respawn.seconds outside [0, 120]")

    @classmethod
    def from_json(cls, raw: Any, where: str = "respawn") -> "CountdownSignal | None":
        if raw is None:
            return None
        if isinstance(raw, bool):
            return cls(visible=raw)
        if isinstance(raw, (int, float)):
            return cls(visible=True, seconds=float(raw))
        if not isinstance(raw, Mapping):
            raise ObservationError(f"{where} must be an object, boolean, number or null")
        visible = bool(raw.get("visible", True))
        seconds = raw.get("seconds")
        if seconds is not None:
            seconds = _number(seconds, f"{where}.seconds")
        return cls(
            visible=visible,
            seconds=seconds,
            confidence=_confidence(raw.get("confidence"), where),
        )

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"visible": self.visible}
        if self.seconds is not None:
            out["seconds"] = self.seconds
        out["confidence"] = self.confidence
        return out


@dataclass(frozen=True)
class FeedSignal:
    """One kill-feed row occupying the bottom bar."""

    marker: str | None = None
    victim: str | None = None
    event_id: str | None = None
    confidence: float = 1.0

    def __post_init__(self) -> None:
        if self.marker is not None and self.marker not in FEED_MARKERS:
            raise ObservationError(
                f"feed.marker must be one of {FEED_MARKERS} or null"
            )

    @classmethod
    def from_json(cls, raw: Any, where: str = "feed") -> "FeedSignal | None":
        if raw is None:
            return None
        if isinstance(raw, str):
            return cls(marker=raw.lower())
        if not isinstance(raw, Mapping):
            raise ObservationError(f"{where} must be an object, string or null")
        marker = raw.get("marker")
        victim = raw.get("victim")
        return cls(
            marker=str(marker).lower() if marker is not None else None,
            victim=str(victim) if victim is not None else None,
            event_id=str(raw["event_id"]) if raw.get("event_id") is not None else None,
            confidence=_confidence(raw.get("confidence"), where),
        )

    def to_json(self) -> dict[str, Any]:
        return {
            "marker": self.marker,
            "victim": self.victim,
            "event_id": self.event_id,
            "confidence": self.confidence,
        }


@dataclass(frozen=True)
class OverlaySignal:
    """Cumulative K/D counters burnt into the frame by the external overlay."""

    visible: bool = True
    kills: int | None = None
    deaths: int | None = None
    confidence: float = 1.0

    def __post_init__(self) -> None:
        for name in ("kills", "deaths"):
            value = getattr(self, name)
            if value is not None and (isinstance(value, bool) or value < 0):
                raise ObservationError(f"overlay.{name} must be a non-negative int")

    @classmethod
    def from_json(cls, raw: Any, where: str = "overlay") -> "OverlaySignal | None":
        if raw is None:
            return None
        if isinstance(raw, bool):
            return cls(visible=raw)
        if not isinstance(raw, Mapping):
            raise ObservationError(f"{where} must be an object, boolean or null")
        visible = bool(raw.get("visible", True))
        kills = raw.get("kills")
        deaths = raw.get("deaths")
        return cls(
            visible=visible,
            kills=int(kills) if kills is not None else None,
            deaths=int(deaths) if deaths is not None else None,
            confidence=_confidence(raw.get("confidence"), where),
        )

    def to_json(self) -> dict[str, Any]:
        return {
            "visible": self.visible,
            "kills": self.kills,
            "deaths": self.deaths,
            "confidence": self.confidence,
        }


@dataclass(frozen=True)
class FrameObservation:
    """One frame of structured observations."""

    t: float
    timer: TimerSignal | None = None
    map: BoolSignal | None = None
    death_banner: BoolSignal | None = None
    respawn: CountdownSignal | None = None
    finish_banner: BoolSignal | None = None
    result_screen: BoolSignal | None = None
    hud: BoolSignal | None = None
    menu: BoolSignal | None = None
    feed: FeedSignal | None = None
    overlay: OverlaySignal | None = None
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.t < 0:
            raise ObservationError("t must be >= 0")
        for name in BOOL_SIGNALS:
            signal = getattr(self, name)
            if signal is not None and not isinstance(signal, BoolSignal):
                raise ObservationError(f"{name} must be a BoolSignal or None")

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> "FrameObservation":
        if not isinstance(raw, Mapping):
            raise ObservationError("frame must be a JSON object")
        if "t" not in raw:
            raise ObservationError("frame.t is required")
        t = _number(raw["t"], "t")
        kwargs: dict[str, Any] = {
            "t": t,
            "timer": TimerSignal.from_json(raw.get("timer")),
            "respawn": CountdownSignal.from_json(raw.get("respawn")),
            "feed": FeedSignal.from_json(raw.get("feed")),
            "overlay": OverlaySignal.from_json(raw.get("overlay")),
        }
        for name in BOOL_SIGNALS:
            kwargs[name] = BoolSignal.from_json(raw.get(name), name)
        extra = sorted(set(raw) - {"t", *SIGNAL_NAMES} - {"meta"})
        if extra:
            raise ObservationError(f"unknown observation fields: {', '.join(extra)}")
        meta = raw.get("meta")
        if meta is not None and not isinstance(meta, Mapping):
            raise ObservationError("meta must be an object")
        kwargs["meta"] = dict(meta) if meta else {}
        return cls(**kwargs)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"t": self.t}
        for name in SIGNAL_NAMES:
            signal = getattr(self, name)
            if signal is not None:
                out[name] = signal.to_json()
        if self.meta:
            out["meta"] = dict(self.meta)
        return out


def parse_observation(raw: Mapping[str, Any] | FrameObservation) -> FrameObservation:
    if isinstance(raw, FrameObservation):
        return raw
    return FrameObservation.from_dict(raw)


def read_jsonl(path: str | Path) -> Iterator[FrameObservation]:
    """Yield frames from a JSONL file, raising on the first malformed line."""

    path = Path(path)
    with path.open("r", encoding="utf-8") as handle:
        for line_no, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                raw = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ObservationError(f"{path}:{line_no}: {exc}") from exc
            try:
                yield FrameObservation.from_dict(raw)
            except ObservationError as exc:
                raise ObservationError(f"{path}:{line_no}: {exc}") from exc


def write_jsonl(path: str | Path, frames: Iterable[FrameObservation]) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as handle:
        for frame in frames:
            handle.write(json.dumps(frame.to_dict(), ensure_ascii=False))
            handle.write("\n")


def describe_schema() -> dict[str, Any]:
    """Machine-readable contract used by ``python -m temporal schema``."""

    return {
        "version": 1,
        "frame_rate_hz": 10.0,
        "unknown": "missing field, null, or detector abstention",
        "signals": {
            "timer": {"type": "object|number|bool|null", "fields": ["visible", "seconds", "confidence"]},
            "map": {"type": "bool|object|null", "means": "X-map open"},
            "death_banner": {"type": "bool|object|null", "means": "centre death banner"},
            "respawn": {"type": "object|number|bool|null", "fields": ["visible", "seconds"]},
            "finish_banner": {"type": "bool|object|null"},
            "result_screen": {"type": "bool|object|null"},
            "hud": {"type": "bool|object|null", "means": "in-battle HUD visible"},
            "menu": {"type": "bool|object|null", "means": "lobby/menu visible"},
            "feed": {"type": "object|string|null", "fields": ["marker", "victim", "event_id"]},
            "overlay": {"type": "object|bool|null", "fields": ["visible", "kills", "deaths"]},
        },
        "states": ["idle", "live", "dead", "map", "dead_map", "finish", "result"],
        "outputs": ["sessions", "deaths", "kills"],
    }
