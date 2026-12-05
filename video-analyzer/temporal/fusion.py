"""Online fusion: observations -> sessions, death episodes and kills.

The fusion layer owns the causal filter, the session bookkeeping and the
episode extraction.  It is deliberately thin: persistence and transition
behaviour come from the learned HMM, not from timers in this file.  The only
bookkeeping constant is the gap after which a kill-feed row is considered gone
(``FEED_GAP_SECONDS``), which turns repeated observations of one row into one
event.

Consuming API::

    fusion = OnlineFusion(params)
    for frame in observations:          # temporal.schema.FrameObservation
        result = fusion.step(frame)
        for event in result.events:
            publish(event)
    fusion.finalize()
    prediction = fusion.prediction()

``step`` is strictly causal: an event is emitted on the frame where the decoded
state changes.  ``prediction`` is a post-hoc view of the same frame states, used
by the evaluator and the failure review page.

Episode definition: a death episode is a maximal run of decoded ``dead`` or
``dead_map`` frames inside an active session.  Its start is therefore the first
frame on which the death UI is recognised, which is the earliest a video-only
system can know about it.  ``confidence`` is the mean posterior of the two dead
states over the run.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Sequence

import numpy as np

from .features import FeatureEncoder
from .hmm import DEAD_STATES, STATE_INDEX, STATES, HMMParams
from .schema import FrameObservation

FEED_ROW_SECONDS = 2.8
# A row is one event while it is on screen.  OCR misses a row for a second or
# more when ink or a banner crosses it; closing on a 0.7 s gap minted duplicate
# kills of the same victim.  Respawn takes several seconds, so the same victim
# cannot be splatted twice inside this window.
FEED_GAP_SECONDS = FEED_ROW_SECONDS

# A death episode stays open across short evidence gaps.  A respawn takes about
# four seconds, and the countdown updates at 1 Hz, so a sub-second gap cannot
# contain a respawn plus a second death; it is the same episode with a missed
# banner/countdown frame.  This is an episode-gap convention, not a recognition
# hold: the death onset is emitted on the first confirmed dead frame.
DEATH_GAP_SECONDS = 1.0
DecoderName = Literal["online", "viterbi", "argmax"]


@dataclass
class FrameState:
    t: float
    state: str
    posterior: float
    session_id: int | None
    dead_posterior: float


@dataclass
class SessionInfo:
    session_id: int
    start: float
    end: float
    active_frames: int = 0


@dataclass
class EpisodeInfo:
    episode_id: int
    session_id: int | None
    start: float
    end: float
    confidence: float
    kind: str = "death"


@dataclass
class KillInfo:
    t: float
    marker: str
    victim: str | None = None
    session_id: int | None = None


@dataclass
class StateRun:
    start: float
    end: float
    state: str
    posterior: float


@dataclass
class StepResult:
    frame: FrameState
    events: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class Prediction:
    match_id: str
    frame_rate_hz: float
    sessions: list[SessionInfo]
    deaths: list[EpisodeInfo]
    kills: list[KillInfo]
    state_runs: list[StateRun]
    frame_states: list[FrameState]
    meta: dict[str, Any] = field(default_factory=dict)

    def session_at(self, t: float) -> SessionInfo | None:
        for session in self.sessions:
            if session.start <= t <= session.end:
                return session
        return None

    def summary(self) -> dict[str, Any]:
        return {
            "sessions": len(self.sessions),
            "deaths": len(self.deaths),
            "kill_feed_kills": sum(1 for kill in self.kills if kill.marker == "kill"),
            "assists": sum(1 for kill in self.kills if kill.marker == "assist"),
            "session_spans": [
                {"start": session.start, "end": session.end}
                for session in self.sessions
            ],
            "death_spans": [
                {"start": death.start, "end": death.end} for death in self.deaths
            ],
        }

    def to_dict(self, *, include_frames: bool = False) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "match_id": self.match_id,
            "frame_rate_hz": self.frame_rate_hz,
            "decoder": self.meta.get("decoder", "online"),
            "summary": self.summary(),
            "sessions": [
                {
                    "session_id": session.session_id,
                    "start": session.start,
                    "end": session.end,
                    "active_frames": session.active_frames,
                }
                for session in self.sessions
            ],
            "deaths": [
                {
                    "episode_id": death.episode_id,
                    "session_id": death.session_id,
                    "start": death.start,
                    "end": death.end,
                    "confidence": death.confidence,
                }
                for death in self.deaths
            ],
            "kills": [
                {
                    "t": kill.t,
                    "marker": kill.marker,
                    "victim": kill.victim,
                    "session_id": kill.session_id,
                }
                for kill in self.kills
            ],
            "state_runs": [
                {
                    "start": run.start,
                    "end": run.end,
                    "state": run.state,
                    "posterior": run.posterior,
                }
                for run in self.state_runs
            ],
            "meta": self.meta,
        }
        if include_frames:
            payload["frames"] = [
                {
                    "t": frame.t,
                    "state": frame.state,
                    "posterior": frame.posterior,
                    "session_id": frame.session_id,
                }
                for frame in self.frame_states
            ]
        return payload


class FeedTracker:
    """Turn persistent feed rows into one event per row onset.

    Several rows are on screen at once, so the tracker keeps one entry per
    ``(marker, victim)`` instead of a single open row.  A row is emitted when it
    first appears and refreshed on every later sighting; it is forgotten only
    after it has been absent for ``gap_s``.  The same victim can therefore be
    killed again later (the old row is gone by then) without a duplicate while
    the row is still on screen.  ``merge_s`` is retained for callers that pass
    the historical row lifetime; absence, not a fixed lifetime, is what closes
    a row now.
    """

    def __init__(
        self, merge_s: float = FEED_ROW_SECONDS, gap_s: float = FEED_GAP_SECONDS
    ) -> None:
        self.merge_s = merge_s
        self.gap_s = gap_s
        self._open: dict[tuple[str, str | None], float] = {}
        self._seen_ids: set[str] = set()
        self.events: list[KillInfo] = []

    def update(self, frame: FrameObservation) -> list[KillInfo]:
        self._close_stale(frame.t)
        feed = frame.feed
        if feed is None or feed.marker is None:
            return []
        event_id = feed.event_id
        if event_id and event_id in self._seen_ids:
            return []
        key = (feed.marker, feed.victim)
        if key in self._open:
            self._open[key] = frame.t
            if event_id:
                self._seen_ids.add(event_id)
            return []
        if event_id:
            self._seen_ids.add(event_id)
        event = KillInfo(t=frame.t, marker=feed.marker, victim=feed.victim)
        self.events.append(event)
        self._open[key] = frame.t
        return [event]

    def _close_stale(self, t: float) -> None:
        for key, last_seen in list(self._open.items()):
            if t - last_seen > self.gap_s:
                del self._open[key]

    def finalize(self) -> None:
        self._open.clear()


class OnlineFusion:
    """Causal decoder and event extractor."""

    def __init__(
        self,
        params: HMMParams,
        *,
        match_id: str = "match",
        feed_merge_s: float = FEED_ROW_SECONDS,
    ) -> None:
        self.params = params
        self.match_id = match_id
        self._dead_indices = np.array([STATE_INDEX[name] for name in DEAD_STATES])
        self._encoder = FeatureEncoder()
        self._feed = FeedTracker(merge_s=feed_merge_s)
        self._log_alpha: np.ndarray | None = None
        self._previous_t: float | None = None
        self._frames: list[FrameState] = []
        self._sessions: list[SessionInfo] = []
        self._deaths: list[EpisodeInfo] = []
        self._session_id: int | None = None
        self._pending_session_start: float | None = None
        self._pending_death_start: float | None = None
        self._death: EpisodeInfo | None = None
        self._death_confidences: list[float] = []
        # First non-dead frame of a possible death gap.  The episode closes
        # only when the gap exceeds DEATH_GAP_SECONDS.
        self._death_gap_start: float | None = None

    # -- causal step ---------------------------------------------------
    def step(self, frame: FrameObservation) -> StepResult:
        features = self._encoder.encode(frame)
        if self._log_alpha is None:
            log_alpha = self.params.initial_log_probs()
            log_alpha = log_alpha + self.params.emission_log_probs(features)
            log_alpha = log_alpha - _logsumexp(log_alpha)
            self._log_alpha = log_alpha
        else:
            dt = 0.0 if self._previous_t is None else frame.t - self._previous_t
            self._log_alpha = self.params.filter_step(
                self._log_alpha, features, max(dt, 0.0)
            )
        posterior = np.exp(self._log_alpha)
        state_index = int(np.argmax(posterior))
        state = STATES[state_index]
        dead_posterior = float(posterior[self._dead_indices].sum())
        events: list[dict[str, Any]] = []

        if self._session_id is None:
            if state == "idle":
                # One non-idle frame is not a battle: a transition/fade can
                # decode as live for a single observation. Require the next
                # frame to confirm it before opening a session.
                self._pending_session_start = None
            elif self._pending_session_start is None:
                self._pending_session_start = frame.t
            else:
                start = self._pending_session_start
                self._pending_session_start = None
                self._session_id = len(self._sessions)
                self._sessions.append(
                    SessionInfo(self._session_id, start=start, end=frame.t)
                )
                events.append(
                    {
                        "type": "session_start",
                        "t": start,
                        "session_id": self._session_id,
                    }
                )
        if self._session_id is not None:
            session = self._sessions[self._session_id]
            if state != "idle":
                session.end = frame.t
                session.active_frames += 1
            else:
                events.append(
                    {
                        "type": "session_end",
                        "t": frame.t,
                        "session_id": self._session_id,
                    }
                )
                self._close_death(frame.t, events)
                self._session_id = None

        is_dead = state in DEAD_STATES and self._session_id is not None
        if is_dead:
            self._death_gap_start = None
        else:
            # One decoded dead frame is not an episode: a false countdown or a
            # one-frame emission flicker must not mint a death. This mirrors the
            # session-start confirmation above. The episode keeps its first dead
            # frame as its start, so event latency is unchanged.
            self._pending_death_start = None
        if is_dead and self._death is None:
            if self._pending_death_start is None:
                self._pending_death_start = frame.t
            else:
                start = self._pending_death_start
                self._pending_death_start = None
                self._death = EpisodeInfo(
                    episode_id=len(self._deaths),
                    session_id=self._session_id,
                    start=start,
                    end=frame.t,
                    confidence=dead_posterior,
                )
                self._death_confidences = [dead_posterior]
                events.append(
                    {
                        "type": "death_start",
                        "t": start,
                        "session_id": self._session_id,
                        "episode_id": self._death.episode_id,
                        "posterior": round(dead_posterior, 4),
                    }
                )
        elif is_dead and self._death is not None:
            self._death.end = frame.t
            self._death_confidences.append(dead_posterior)
        elif not is_dead and self._death is not None:
            if self._death_gap_start is None:
                self._death_gap_start = frame.t
            elif frame.t - self._death_gap_start >= DEATH_GAP_SECONDS:
                self._close_death(self._death_gap_start, events)
                self._death_gap_start = None

        for event in self._feed.update(frame):
            event.session_id = self._session_id
            events.append(
                {
                    "type": "kill_feed",
                    "t": event.t,
                    "marker": event.marker,
                    "victim": event.victim,
                    "session_id": event.session_id,
                }
            )

        frame_state = FrameState(
            t=frame.t,
            state=state,
            posterior=float(posterior[state_index]),
            session_id=self._session_id,
            dead_posterior=dead_posterior,
        )
        self._frames.append(frame_state)
        self._previous_t = frame.t
        return StepResult(frame=frame_state, events=events)

    def _close_death(self, t: float, events: list[dict[str, Any]]) -> None:
        if self._death is None:
            return
        death = self._death
        death.end = t
        death.confidence = (
            float(np.mean(self._death_confidences)) if self._death_confidences else 0.0
        )
        self._deaths.append(death)
        events.append(
            {
                "type": "death_end",
                "t": t,
                "session_id": death.session_id,
                "episode_id": death.episode_id,
                "duration": round(death.end - death.start, 3),
            }
        )
        self._death = None
        self._death_confidences = []
        self._death_gap_start = None

    def finalize(self) -> list[dict[str, Any]]:
        """Close any open episode/session at the end of the stream."""

        events: list[dict[str, Any]] = []
        if self._frames:
            last_t = self._frames[-1].t
            self._close_death(last_t, events)
            if self._session_id is not None:
                session = self._sessions[self._session_id]
                session.end = last_t
                events.append(
                    {
                        "type": "session_end",
                        "t": last_t,
                        "session_id": self._session_id,
                        "reason": "eof",
                    }
                )
                self._session_id = None
        self._feed.finalize()
        return events

    def prediction(self) -> Prediction:
        sessions = self._sessions
        deaths = self._deaths
        if self._death is not None:
            # finalize() was not called; expose the open episode at the last frame.
            deaths = list(deaths) + [self._death]
        return _prediction_from_path(
            match_id=self.match_id,
            frame_rate_hz=self.params.frame_rate_hz,
            frame_states=self._frames,
            sessions=sessions,
            deaths=deaths,
            feed_events=list(self._feed.events),
            meta={"decoder": "online"},
        )


def _logsumexp(values: np.ndarray) -> np.ndarray:
    peak = float(np.max(values))
    return peak + float(np.log(np.sum(np.exp(values - peak))))


def _prediction_from_path(
    *,
    match_id: str,
    frame_rate_hz: float,
    frame_states: list[FrameState],
    sessions: list[SessionInfo] | None = None,
    deaths: list[EpisodeInfo] | None = None,
    feed_events: list[KillInfo] | None = None,
    meta: dict[str, Any] | None = None,
) -> Prediction:
    if not frame_states:
        return Prediction(
            match_id=match_id,
            frame_rate_hz=frame_rate_hz,
            sessions=[],
            deaths=[],
            kills=[],
            state_runs=[],
            frame_states=[],
            meta=dict(meta or {}),
        )
    sessions = sessions if sessions is not None else _sessions_from_frames(frame_states)
    deaths = (
        deaths if deaths is not None else _deaths_from_frames(frame_states, sessions)
    )
    kills = []
    for event in feed_events or []:
        session_id = None
        for session in sessions:
            if session.start <= event.t <= session.end:
                session_id = session.session_id
                break
        kills.append(
            KillInfo(
                t=event.t,
                marker=event.marker,
                victim=event.victim,
                session_id=session_id,
            )
        )
    return Prediction(
        match_id=match_id,
        frame_rate_hz=frame_rate_hz,
        sessions=sessions,
        deaths=deaths,
        kills=kills,
        state_runs=_state_runs(frame_states),
        frame_states=frame_states,
        meta=dict(meta or {}),
    )


def _state_runs(frames: Sequence[FrameState]) -> list[StateRun]:
    runs: list[StateRun] = []
    if not frames:
        return runs
    start = frames[0].t
    state = frames[0].state
    values = [frames[0].posterior]
    previous_t = frames[0].t
    for frame in frames[1:]:
        if frame.state != state:
            runs.append(
                StateRun(
                    start=start,
                    end=previous_t,
                    state=state,
                    posterior=float(np.mean(values)),
                )
            )
            start = frame.t
            state = frame.state
            values = []
        values.append(frame.posterior)
        previous_t = frame.t
    runs.append(
        StateRun(
            start=start,
            end=previous_t,
            state=state,
            posterior=float(np.mean(values)),
        )
    )
    return runs


def _sessions_from_frames(frames: Sequence[FrameState]) -> list[SessionInfo]:
    sessions: list[SessionInfo] = []
    current: SessionInfo | None = None
    for frame in frames:
        if frame.state == "idle":
            if current is not None:
                sessions.append(current)
                current = None
            continue
        if current is None:
            current = SessionInfo(len(sessions), start=frame.t, end=frame.t)
        current.end = frame.t
        current.active_frames += 1
    if current is not None:
        sessions.append(current)
    return sessions


def _deaths_from_frames(
    frames: Sequence[FrameState], sessions: Sequence[SessionInfo]
) -> list[EpisodeInfo]:
    deaths: list[EpisodeInfo] = []
    current: list[FrameState] = []
    sentinel = FrameState(-1.0, "idle", 1.0, None, 0.0)
    for frame in list(frames) + [sentinel]:
        is_dead = frame.state in DEAD_STATES and frame.session_id is not None
        if is_dead:
            current.append(frame)
            continue
        if current:
            start = current[0].t
            end = current[-1].t
            session_id = next(
                (
                    session.session_id
                    for session in sessions
                    if session.start <= start <= session.end
                ),
                current[0].session_id,
            )
            deaths.append(
                EpisodeInfo(
                    episode_id=len(deaths),
                    session_id=session_id,
                    start=start,
                    end=end,
                    confidence=float(
                        np.mean([item.dead_posterior for item in current])
                    ),
                )
            )
            current = []
    return deaths


def _frame_states_from_path(
    frames: Sequence[FrameObservation],
    posteriors: np.ndarray,
    path: np.ndarray,
) -> list[FrameState]:
    out: list[FrameState] = []
    dead_indices = [STATE_INDEX[name] for name in DEAD_STATES]
    for frame, posterior, state_index in zip(frames, posteriors, path):
        state_name = STATES[int(state_index)]
        out.append(
            FrameState(
                t=frame.t,
                state=state_name,
                posterior=float(posterior[int(state_index)]),
                session_id=None,
                dead_posterior=float(posterior[dead_indices].sum()),
            )
        )
    sessions = _sessions_from_frames(out)
    for state in out:
        for session in sessions:
            if session.start <= state.t <= session.end:
                state.session_id = session.session_id
                break
    return out


def _feed_events(frames: Sequence[FrameObservation]) -> list[KillInfo]:
    tracker = FeedTracker()
    events: list[KillInfo] = []
    for frame in frames:
        events.extend(tracker.update(frame))
    tracker.finalize()
    return events


def decode(
    params: HMMParams,
    frames: Sequence[FrameObservation],
    *,
    match_id: str = "match",
    decoder: DecoderName = "online",
) -> Prediction:
    """Decode an observation stream with the requested decoder."""

    if decoder == "online":
        fusion = OnlineFusion(params, match_id=match_id)
        for frame in frames:
            fusion.step(frame)
        fusion.finalize()
        return fusion.prediction()

    if decoder == "viterbi":
        posteriors = params.forward(frames)
        path = params.viterbi(frames)
        frame_states = _frame_states_from_path(frames, posteriors, path)
        return _prediction_from_path(
            match_id=match_id,
            frame_rate_hz=params.frame_rate_hz,
            frame_states=frame_states,
            feed_events=_feed_events(frames),
            meta={"decoder": "viterbi"},
        )

    if decoder == "argmax":
        encoder = FeatureEncoder()
        log_emissions = [params.emission_log_probs(encoder.encode(frame)) for frame in frames]
        matrix = (
            np.vstack(log_emissions) if log_emissions else np.zeros((0, len(STATES)))
        )
        path = (
            np.argmax(matrix, axis=1) if len(matrix) else np.zeros(0, dtype=np.int64)
        )
        posteriors = _softmax(matrix) if len(matrix) else matrix
        frame_states = _frame_states_from_path(frames, posteriors, path)
        return _prediction_from_path(
            match_id=match_id,
            frame_rate_hz=params.frame_rate_hz,
            frame_states=frame_states,
            feed_events=_feed_events(frames),
            meta={"decoder": "argmax"},
        )

    raise ValueError(f"unknown decoder {decoder!r}")


def _softmax(matrix: np.ndarray) -> np.ndarray:
    shifted = matrix - np.max(matrix, axis=1, keepdims=True)
    values = np.exp(shifted)
    return values / values.sum(axis=1, keepdims=True)
