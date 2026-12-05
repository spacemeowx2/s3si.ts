"""Event-level metrics for temporal fusion.

Frame accuracy is reported, but it is not the product metric.  The product
metrics are:

* one battle session per match, with a bounded start/end error and no false
  reset (a predicted new session inside a running battle);
* death episodes matched by start time;
* kill-feed events de-duplicated to one event per row.

Everything is computed against the hand-verified annotation, with explicit
coverage metadata so a partial label set cannot silently flatter recall.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Sequence

from .annotation import MatchAnnotation, Window
from .fusion import EpisodeInfo, KillInfo, Prediction, SessionInfo

DEFAULT_SESSION_TOLERANCE_S = 3.0
DEFAULT_DEATH_TOLERANCE_S = 2.0
DEFAULT_KILL_TOLERANCE_S = 1.5


def gt_sessions(annotation: MatchAnnotation) -> list[SessionInfo]:
    sessions: list[SessionInfo] = []
    current: SessionInfo | None = None
    for segment in annotation.segments:
        if segment.state == "idle":
            if current is not None:
                sessions.append(current)
                current = None
            continue
        if current is None:
            current = SessionInfo(len(sessions), start=segment.start, end=segment.end)
        current.end = segment.end
    if current is not None:
        sessions.append(current)
    return sessions


def match_times(
    predictions: Sequence[float], truths: Sequence[float], tolerance: float
) -> tuple[list[tuple[int, int, float]], list[int], list[int]]:
    """Greedy one-to-one nearest matching, same protocol as eval/events.py."""

    used = [False] * len(truths)
    pairs: list[tuple[int, int, float]] = []
    false_positives: list[int] = []
    order = sorted(range(len(predictions)), key=lambda i: predictions[i])
    for pred_index in order:
        best = None
        best_dt = tolerance + 1.0
        for truth_index, truth in enumerate(truths):
            if used[truth_index]:
                continue
            dt = abs(predictions[pred_index] - truth)
            if dt <= tolerance and dt < best_dt:
                best = truth_index
                best_dt = dt
        if best is None:
            false_positives.append(pred_index)
        else:
            used[best] = True
            pairs.append((pred_index, best, best_dt))
    false_negatives = [i for i, seen in enumerate(used) if not seen]
    return pairs, false_positives, false_negatives


def _prf(tp: int, fp: int, fn: int) -> dict[str, float | None]:
    precision = tp / (tp + fp) if tp + fp else None
    recall = tp / (tp + fn) if tp + fn else None
    f1 = (
        2 * precision * recall / (precision + recall)
        if precision is not None and recall is not None and precision + recall
        else None
    )
    return {"precision": precision, "recall": recall, "f1": f1}


def _mean(values: Iterable[float]) -> float | None:
    values = list(values)
    return sum(values) / len(values) if values else None


def session_metrics(
    prediction: Prediction,
    annotation: MatchAnnotation,
    *,
    tolerance: float = DEFAULT_SESSION_TOLERANCE_S,
    false_reset_window: Window | None = None,
) -> dict[str, Any]:
    truth = gt_sessions(annotation)
    predicted = prediction.sessions
    pairs, fp, fn = match_times(
        [session.start for session in predicted],
        [session.start for session in truth],
        tolerance,
    )
    start_errors = [abs(predicted[p].start - truth[t].start) for p, t, _ in pairs]
    end_errors = [abs(predicted[p].end - truth[t].end) for p, t, _ in pairs]
    false_reset_times = [predicted[index].start for index in fp]
    window = false_reset_window
    false_reset_at_173_8 = (
        None if window is None else any(window.contains(t) for t in false_reset_times)
    )

    death_windows = [death.t_ui for death in annotation.deaths]
    covering = []
    for t in death_windows:
        session = prediction.session_at(t)
        covering.append(None if session is None else session.session_id)
    single_session_covers_deaths = (
        len([value for value in covering if value is not None]) == len(covering)
        and len(set(covering)) <= 1
    )

    return {
        "gt": len(truth),
        "pred": len(predicted),
        "tp": len(pairs),
        "fp": len(fp),
        "fn": len(fn),
        "count_exact": len(truth) == len(predicted),
        "start_mae": _mean(start_errors),
        "start_max_error": max(start_errors) if start_errors else None,
        "end_mae": _mean(end_errors),
        "false_resets": len(false_reset_times),
        "false_reset_times": false_reset_times,
        "false_reset_at_173_8": false_reset_at_173_8,
        "single_session_covers_deaths": single_session_covers_deaths,
        "death_session_ids": covering,
        "runs": len(prediction.state_runs),
    }


def death_metrics(
    prediction: Prediction,
    annotation: MatchAnnotation,
    *,
    window: Window | None = None,
    tolerance: float = DEFAULT_DEATH_TOLERANCE_S,
) -> dict[str, Any]:
    truths = [
        death
        for death in annotation.deaths
        if window is None or window.contains(death.t_ui)
    ]
    predicted: list[EpisodeInfo] = [
        death
        for death in prediction.deaths
        if window is None or window.contains(death.start)
    ]
    pairs, fp, fn = match_times(
        [death.start for death in predicted],
        [death.t_ui for death in truths],
        tolerance,
    )
    start_errors = [predicted[p].start - truths[t].t_ui for p, t, _ in pairs]
    duration_errors = [
        (predicted[p].end - predicted[p].start) - (truths[t].t_respawn or truths[t].t_ui) + truths[t].t_ui
        for p, t, _ in pairs
    ]
    hit_lags = [predicted[p].start - truths[t].t_hit for p, t, _ in pairs]
    metrics = {
        "gt": len(truths),
        "pred": len(predicted),
        "tp": len(pairs),
        "fp": len(fp),
        "fn": len(fn),
        "count_exact": len(truths) == len(predicted),
        "start_bias": _mean(start_errors),
        "start_mae": _mean([abs(value) for value in start_errors]),
        "duration_mae": _mean([abs(value) for value in duration_errors]),
        "hit_lag": _mean(hit_lags),
        "pairs": [
            {
                "pred_t": predicted[p].start,
                "truth_t": truths[t].t_ui,
                "truth_hit_t": truths[t].t_hit,
                "dt": predicted[p].start - truths[t].t_ui,
                "pred_end": predicted[p].end,
                "truth_respawn_t": truths[t].t_respawn,
            }
            for p, t, _ in pairs
        ],
        "false_positives": [predicted[i].start for i in fp],
        "missed": [truths[i].t_ui for i in fn],
    }
    metrics.update(_prf(len(pairs), len(fp), len(fn)))
    return metrics


def kill_metrics(
    prediction: Prediction,
    annotation: MatchAnnotation,
    *,
    window: Window | None = None,
    tolerance: float = DEFAULT_KILL_TOLERANCE_S,
) -> dict[str, Any]:
    truths = [
        kill
        for kill in annotation.kills
        if kill.marker == "kill" and (window is None or window.contains(kill.t))
    ]
    predicted = [
        kill
        for kill in prediction.kills
        if kill.marker == "kill" and (window is None or window.contains(kill.t))
    ]
    pairs, fp, fn = match_times(
        [kill.t for kill in predicted],
        [kill.t for kill in truths],
        tolerance,
    )
    offsets = [predicted[p].t - truths[t].t for p, t, _ in pairs]
    metrics = {
        "gt": len(truths),
        "pred": len(predicted),
        "tp": len(pairs),
        "fp": len(fp),
        "fn": len(fn),
        "count_exact": len(truths) == len(predicted),
        "offset_bias": _mean(offsets),
        "offset_mae": _mean([abs(value) for value in offsets]),
        "pairs": [
            {
                "pred_t": predicted[p].t,
                "truth_t": truths[t].t,
                "dt": predicted[p].t - truths[t].t,
                "victim": truths[t].victim,
            }
            for p, t, _ in pairs
        ],
        "false_positives": [predicted[i].t for i in fp],
        "missed": [truths[i].t for i in fn],
    }
    metrics.update(_prf(len(pairs), len(fp), len(fn)))
    return metrics


def frame_metrics(
    prediction: Prediction,
    annotation: MatchAnnotation,
    *,
    window: Window | None = None,
) -> dict[str, Any]:
    frames = [
        frame
        for frame in prediction.frame_states
        if window is None or window.contains(frame.t)
    ]
    total = len(frames)
    if not total:
        return {"frames": 0}
    exact = 0
    active = 0
    dead_tp = dead_fp = dead_fn = 0
    confusion: dict[str, int] = {}
    gt_counts: dict[str, int] = {}
    for frame in frames:
        truth = annotation.state_at(frame.t)
        gt_counts[truth] = gt_counts.get(truth, 0) + 1
        key = f"{truth}->{frame.state}"
        confusion[key] = confusion.get(key, 0) + 1
        if truth == frame.state:
            exact += 1
        if (truth != "idle") == (frame.state != "idle"):
            active += 1
        truth_dead = truth in ("dead", "dead_map")
        pred_dead = frame.state in ("dead", "dead_map")
        if truth_dead and pred_dead:
            dead_tp += 1
        elif pred_dead:
            dead_fp += 1
        elif truth_dead:
            dead_fn += 1
    majority = max(gt_counts.values()) / total
    return {
        "frames": total,
        "exact_accuracy": exact / total,
        "active_accuracy": active / total,
        "majority_baseline": majority,
        "dead_frame": {
            **_prf(dead_tp, dead_fp, dead_fn),
            "tp": dead_tp,
            "fp": dead_fp,
            "fn": dead_fn,
        },
        "gt_state_frames": gt_counts,
        "confusion": dict(
            sorted(confusion.items(), key=lambda item: -item[1])
        ),
    }


def evaluate_prediction(
    prediction: Prediction,
    annotation: MatchAnnotation,
    *,
    window: Window | None = None,
    session_tolerance: float = DEFAULT_SESSION_TOLERANCE_S,
    death_tolerance: float = DEFAULT_DEATH_TOLERANCE_S,
    kill_tolerance: float = DEFAULT_KILL_TOLERANCE_S,
) -> dict[str, Any]:
    false_reset_window = next(
        (item for item in annotation.windows if item.name == "false_reset"), None
    )
    result = {
        "match_id": annotation.match_id,
        "window": None
        if window is None
        else {"name": window.name, "start": window.start, "end": window.end},
        "sessions": session_metrics(
            prediction,
            annotation,
            tolerance=session_tolerance,
            false_reset_window=false_reset_window,
        ),
        "deaths": death_metrics(
            prediction, annotation, window=window, tolerance=death_tolerance
        ),
        "kills": kill_metrics(
            prediction, annotation, window=window, tolerance=kill_tolerance
        ),
        "frames": frame_metrics(prediction, annotation, window=window),
        "coverage": dict(annotation.scope),
    }
    result["checks"] = checks(result)
    return result


def checks(metrics: dict[str, Any]) -> dict[str, bool]:
    sessions = metrics["sessions"]
    deaths = metrics["deaths"]
    kills = metrics["kills"]
    return {
        "one_session": sessions["count_exact"] and sessions["tp"] == 1,
        "no_false_reset": sessions["false_resets"] == 0,
        "false_reset_173_8_ignored": sessions["false_reset_at_173_8"] is not True,
        "single_session_covers_deaths": sessions["single_session_covers_deaths"],
        "death_count_exact": deaths["count_exact"],
        "kill_count_exact": kills["count_exact"],
    }


def aggregate(metrics_list: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Pool event TP/FP/FN and frame counts across matches/windows."""

    if not metrics_list:
        return {}
    death_tp = sum(item["deaths"]["tp"] for item in metrics_list)
    death_fp = sum(item["deaths"]["fp"] for item in metrics_list)
    death_fn = sum(item["deaths"]["fn"] for item in metrics_list)
    kill_tp = sum(item["kills"]["tp"] for item in metrics_list)
    kill_fp = sum(item["kills"]["fp"] for item in metrics_list)
    kill_fn = sum(item["kills"]["fn"] for item in metrics_list)
    frames = sum(item["frames"].get("frames", 0) for item in metrics_list)
    exact = sum(
        item["frames"].get("exact_accuracy", 0.0) * item["frames"].get("frames", 0)
        for item in metrics_list
    )
    gt_sessions = sum(item["sessions"]["gt"] for item in metrics_list)
    pred_sessions = sum(item["sessions"]["pred"] for item in metrics_list)
    false_resets = sum(item["sessions"]["false_resets"] for item in metrics_list)
    exact_sessions = sum(1 for item in metrics_list if item["sessions"]["count_exact"])
    return {
        "matches": len(metrics_list),
        "deaths": {
            "tp": death_tp,
            "fp": death_fp,
            "fn": death_fn,
            **_prf(death_tp, death_fp, death_fn),
        },
        "kills": {
            "tp": kill_tp,
            "fp": kill_fp,
            "fn": kill_fn,
            **_prf(kill_tp, kill_fp, kill_fn),
        },
        "frames": {
            "frames": frames,
            "exact_accuracy": exact / frames if frames else None,
        },
        "sessions": {
            "gt": gt_sessions,
            "pred": pred_sessions,
            "count_exact_matches": exact_sessions,
            "false_resets": false_resets,
            "all_checks_pass": all(
                all(item["checks"].values()) for item in metrics_list
            ),
        },
    }
