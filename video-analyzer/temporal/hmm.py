"""A small hidden Markov model over structured observations.

Seven latent states describe what the *session* is doing, not what the whole
screen looks like:

===========  ==========================================================
``idle``      no battle; lobby, matchmaking or the pre-battle intro
``live``      in battle, player alive, no X-map
``dead``      in battle, death UI visible (banner and/or respawn countdown)
``map``       in battle, X-map open, player alive
``dead_map``  in battle, X-map open and it covers the death banner
``finish``    ``Finish!`` banner
``result``    post-battle result screens
===========  ==========================================================

The model is generative: a start distribution, a 7x7 transition matrix and one
categorical emission table per observation feature (conditional independence
given the state).  All parameters are estimated in closed form from labelled
sequences.  There are no hold timers and no scene thresholds: persistence of a
state comes from its learned self-transition probability, and a state change
requires enough evidence to overcome the learned transition prior.

Two decoding modes are provided:

``forward``
    Causal filtering.  This is the online path: at frame *t* it only uses
    observations up to *t*.
``viterbi``
    Offline most-likely path, for failure review.  Never used by the live path.

Transition times are defined on a discrete chain at ``frame_rate_hz``.  If a
caller samples at a different dt, :meth:`HMMParams.advance` exponentiates the
transition matrix, so a model trained at 10 Hz remains valid at 5 or 20 Hz.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Sequence

import numpy as np
from numpy.typing import NDArray

from .features import FEATURE_ORDER, FEATURE_VALUES, FeatureEncoder
from .schema import FrameObservation

STATES: tuple[str, ...] = (
    "idle",
    "live",
    "dead",
    "map",
    "dead_map",
    "finish",
    "result",
)
STATE_INDEX: dict[str, int] = {name: i for i, name in enumerate(STATES)}
ACTIVE_STATES = frozenset(STATES[1:])
DEAD_STATES = ("dead", "dead_map")
MODEL_VERSION = 1


class ModelError(ValueError):
    """Malformed model file or incompatible feature alphabet."""


def _normalise_rows(matrix: NDArray[np.float64]) -> NDArray[np.float64]:
    totals = matrix.sum(axis=1, keepdims=True)
    if np.any(totals <= 0):
        raise ModelError("cannot normalise a row with zero mass")
    return matrix / totals


def logsumexp(values: NDArray[np.float64], axis: int) -> NDArray[np.float64]:
    peak = np.max(values, axis=axis, keepdims=True)
    peak = np.where(np.isfinite(peak), peak, 0.0)
    return np.squeeze(peak, axis=axis) + np.log(
        np.sum(np.exp(values - peak), axis=axis)
    )


def _fractional_matrix_power(
    matrix: NDArray[np.float64], exponent: float
) -> NDArray[np.float64]:
    """``matrix ** exponent`` for a row-stochastic matrix.

    Integer exponents use repeated squaring.  Fractional exponents (e.g. a
    5 Hz caller on a 10 Hz model) use an eigendecomposition, clip numerical
    noise and renormalise the rows.
    """

    if exponent <= 0:
        return np.eye(matrix.shape[0])
    rounded = int(round(exponent))
    if abs(exponent - rounded) < 1e-9 and rounded >= 1:
        return np.linalg.matrix_power(matrix, rounded)
    values, vectors = np.linalg.eig(matrix)
    powered = np.diag(np.power(values.astype(np.complex128), exponent))
    result = (vectors @ powered @ np.linalg.inv(vectors)).real
    result = np.clip(result, 0.0, None)
    return _normalise_rows(result)


@dataclass
class LabeledSequence:
    """A rendered observation stream plus its ground-truth latent states."""

    frames: list[FrameObservation]
    states: list[str]
    name: str = ""

    def __post_init__(self) -> None:
        if len(self.frames) != len(self.states):
            raise ModelError(
                f"{self.name}: {len(self.frames)} frames but {len(self.states)} labels"
            )
        unknown = sorted(set(self.states) - set(STATES))
        if unknown:
            raise ModelError(f"{self.name}: unknown states {unknown}")


@dataclass
class HMMParams:
    states: tuple[str, ...]
    start: NDArray[np.float64]
    trans: NDArray[np.float64]
    emissions: dict[str, NDArray[np.float64]]
    feature_values: dict[str, tuple[str, ...]]
    frame_rate_hz: float = 10.0
    meta: dict[str, Any] = field(default_factory=dict)
    _index: dict[str, dict[str, int]] = field(default_factory=dict, repr=False)
    _trans_cache: dict[int, NDArray[np.float64]] = field(
        default_factory=dict, repr=False
    )

    def __post_init__(self) -> None:
        self.start = np.asarray(self.start, dtype=np.float64)
        self.trans = np.asarray(self.trans, dtype=np.float64)
        self.emissions = {
            name: np.asarray(table, dtype=np.float64)
            for name, table in self.emissions.items()
        }
        if self.start.shape != (len(self.states),):
            raise ModelError("start distribution has the wrong shape")
        if self.trans.shape != (len(self.states), len(self.states)):
            raise ModelError("transition matrix has the wrong shape")
        for name in FEATURE_ORDER:
            if name not in self.emissions:
                raise ModelError(f"missing emission table for {name!r}")
            alphabet = self.feature_values.get(name)
            if alphabet != FEATURE_VALUES[name]:
                raise ModelError(
                    f"feature alphabet for {name!r} does not match this build"
                )
            table = self.emissions[name]
            if table.shape != (len(self.states), len(alphabet)):
                raise ModelError(f"emission table for {name!r} has the wrong shape")
        self._index = {
            name: {value: i for i, value in enumerate(values)}
            for name, values in self.feature_values.items()
        }

    # -- fitting -------------------------------------------------------
    @classmethod
    def fit(
        cls,
        sequences: Sequence[LabeledSequence],
        *,
        frame_rate_hz: float = 10.0,
        start_smoothing: float = 1.0,
        transition_smoothing: float = 0.01,
        emission_smoothing: float = 0.5,
        meta: dict[str, Any] | None = None,
    ) -> "HMMParams":
        """Closed-form maximum-likelihood estimate from labelled sequences.

        ``transition_smoothing`` is deliberately small: transitions that never
        happen in the labels (for example ``live -> idle``) keep a tiny floor so
        the model can still explain a mid-battle quit, but a single noisy frame
        cannot break a session.
        """

        if not sequences:
            raise ModelError("at least one labelled sequence is required")
        n_states = len(STATES)
        start_counts = np.full(n_states, start_smoothing, dtype=np.float64)
        trans_counts = np.full(
            (n_states, n_states), transition_smoothing, dtype=np.float64
        )
        emission_counts = {
            name: np.full(
                (n_states, len(FEATURE_VALUES[name])),
                emission_smoothing,
                dtype=np.float64,
            )
            for name in FEATURE_ORDER
        }
        total_frames = 0
        for sequence in sequences:
            encoder = FeatureEncoder()
            previous = None
            for frame, state_name in zip(sequence.frames, sequence.states):
                state = STATE_INDEX[state_name]
                features = encoder.encode(frame)
                for name, value in features.items():
                    emission_counts[name][state, FEATURE_VALUES[name].index(value)] += 1
                if previous is None:
                    start_counts[state] += 1
                else:
                    trans_counts[previous, state] += 1
                previous = state
                total_frames += 1
        trans = _normalise_rows(trans_counts)
        emissions = {
            name: _normalise_rows(table) for name, table in emission_counts.items()
        }
        start = start_counts / start_counts.sum()
        metadata = dict(meta or {})
        metadata.update(
            {
                "model_version": MODEL_VERSION,
                "frames": total_frames,
                "sequences": len(sequences),
                "start_smoothing": start_smoothing,
                "transition_smoothing": transition_smoothing,
                "emission_smoothing": emission_smoothing,
            }
        )
        return cls(
            states=STATES,
            start=start,
            trans=trans,
            emissions=emissions,
            feature_values={name: tuple(values) for name, values in FEATURE_VALUES.items()},
            frame_rate_hz=frame_rate_hz,
            meta=metadata,
        )

    # -- inference -----------------------------------------------------
    def emission_log_probs(self, features: dict[str, str]) -> NDArray[np.float64]:
        out = np.zeros(len(self.states), dtype=np.float64)
        for name in FEATURE_ORDER:
            index = self._index[name][features[name]]
            out += np.log(self.emissions[name][:, index])
        return out

    def advance(self, dt_s: float) -> NDArray[np.float64]:
        key = int(round(dt_s * 1000))
        cached = self._trans_cache.get(key)
        if cached is None:
            cached = _fractional_matrix_power(self.trans, dt_s * self.frame_rate_hz)
            self._trans_cache[key] = cached
        return cached

    def initial_log_probs(self) -> NDArray[np.float64]:
        return np.log(np.clip(self.start, 1e-300, None))

    def filter_step(
        self,
        log_alpha: NDArray[np.float64],
        features: dict[str, str],
        dt_s: float,
    ) -> NDArray[np.float64]:
        log_trans = np.log(np.clip(self.advance(dt_s), 1e-300, None))
        predicted = logsumexp(log_alpha[:, None] + log_trans, axis=0)
        updated = predicted + self.emission_log_probs(features)
        normalised = updated - logsumexp(updated, axis=0)
        return normalised

    def forward(
        self,
        frames: Sequence[FrameObservation],
        *,
        dt_s: float | None = None,
    ) -> NDArray[np.float64]:
        """Causal filtered posteriors, shape ``(len(frames), n_states)``."""

        if not frames:
            return np.zeros((0, len(self.states)))
        encoder = FeatureEncoder()
        log_alpha = self.initial_log_probs()
        posteriors = []
        previous_t = None
        for frame in frames:
            features = encoder.encode(frame)
            if previous_t is None:
                log_alpha = log_alpha + self.emission_log_probs(features)
                log_alpha = log_alpha - logsumexp(log_alpha, axis=0)
            else:
                step = dt_s if dt_s is not None else max(frame.t - previous_t, 0.0)
                log_alpha = self.filter_step(log_alpha, features, step)
            posteriors.append(np.exp(log_alpha))
            previous_t = frame.t
        return np.vstack(posteriors)

    def viterbi(
        self,
        frames: Sequence[FrameObservation],
        *,
        dt_s: float | None = None,
    ) -> NDArray[np.int64]:
        """Offline most-likely state path (failure review only)."""

        n = len(self.states)
        if not frames:
            return np.zeros(0, dtype=np.int64)
        encoder = FeatureEncoder()
        log_start = self.initial_log_probs()
        previous_t = None
        score = log_start
        backpointers: list[NDArray[np.int64]] = []
        for frame in frames:
            features = encoder.encode(frame)
            emit = self.emission_log_probs(features)
            if previous_t is None:
                score = score + emit
                backpointers.append(np.full(n, -1, dtype=np.int64))
            else:
                step = dt_s if dt_s is not None else max(frame.t - previous_t, 0.0)
                log_trans = np.log(np.clip(self.advance(step), 1e-300, None))
                candidates = score[:, None] + log_trans
                best_prev = np.argmax(candidates, axis=0)
                score = candidates[best_prev, np.arange(n)] + emit
                backpointers.append(best_prev.astype(np.int64))
            previous_t = frame.t
        path = np.zeros(len(frames), dtype=np.int64)
        path[-1] = int(np.argmax(score))
        for i in range(len(frames) - 1, 0, -1):
            path[i - 1] = backpointers[i][path[i]]
        return path

    # -- inspection ----------------------------------------------------
    def transition_table(self, *, min_probability: float = 0.0) -> list[dict[str, Any]]:
        rows = []
        for i, source in enumerate(self.states):
            for j, target in enumerate(self.states):
                probability = float(self.trans[i, j])
                if probability > min_probability:
                    rows.append(
                        {"from": source, "to": target, "probability": probability}
                    )
        return sorted(rows, key=lambda row: -row["probability"])

    def emission_row(self, feature: str, state: str) -> dict[str, float]:
        index = STATE_INDEX[state]
        return {
            value: float(self.emissions[feature][index, i])
            for i, value in enumerate(self.feature_values[feature])
        }

    def summary(self) -> dict[str, Any]:
        return {
            "states": list(self.states),
            "frame_rate_hz": self.frame_rate_hz,
            "meta": self.meta,
            "top_transitions": self.transition_table()[:16],
            "overlay_reset": {
                state: self.emission_row("overlay", state)["reset"]
                for state in self.states
            },
            "overlay_reset_given_live": self.emission_row("overlay", "live")["reset"],
        }

    # -- persistence ---------------------------------------------------
    def to_dict(self) -> dict[str, Any]:
        return {
            "version": MODEL_VERSION,
            "states": list(self.states),
            "frame_rate_hz": self.frame_rate_hz,
            "start": [float(value) for value in self.start],
            "trans": [[float(value) for value in row] for row in self.trans],
            "emissions": {
                name: [[float(value) for value in row] for row in table]
                for name, table in self.emissions.items()
            },
            "feature_values": {
                name: list(values) for name, values in self.feature_values.items()
            },
            "meta": self.meta,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "HMMParams":
        if raw.get("version") != MODEL_VERSION:
            raise ModelError(f"unsupported model version {raw.get('version')!r}")
        if tuple(raw["states"]) != STATES:
            raise ModelError("model states do not match this build")
        feature_values = {
            name: tuple(values) for name, values in raw["feature_values"].items()
        }
        return cls(
            states=STATES,
            start=np.asarray(raw["start"], dtype=np.float64),
            trans=np.asarray(raw["trans"], dtype=np.float64),
            emissions={
                name: np.asarray(table, dtype=np.float64)
                for name, table in raw["emissions"].items()
            },
            feature_values=feature_values,
            frame_rate_hz=float(raw.get("frame_rate_hz", 10.0)),
            meta=dict(raw.get("meta") or {}),
        )

    def save(self, path: str | Path) -> None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(self.to_dict(), indent=2, ensure_ascii=False),
            encoding="utf-8",
        )

    @classmethod
    def load(cls, path: str | Path) -> "HMMParams":
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        return cls.from_dict(raw)


def fit_from_sequences(
    sequences: Iterable[LabeledSequence], **kwargs: Any
) -> HMMParams:
    return HMMParams.fit(list(sequences), **kwargs)
