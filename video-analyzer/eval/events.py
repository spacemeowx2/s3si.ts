"""Event-level evaluation for match predictions.

Predictions are JSONL event streams emitted by the analyzer. Truth is a JSON
document per match with optional event timestamps and the final result totals
from SplatNet / the result screen.

The point is to stop reporting frame accuracy: a kill is one event, one card,
one overlay row. We match predicted and true events with a small time tolerance
and also compare the final counts.
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path

KINDS = ("kill", "death")
DEFAULT_TOLERANCE_S = 1.0


@dataclass(frozen=True)
class Event:
    kind: str
    t: float
    victim: str | None = None


def as_event(raw: object) -> Event | None:
    if not isinstance(raw, dict):
        return None
    kind = raw.get("event")
    if kind not in KINDS:
        return None
    try:
        t = float(raw["t"])
    except (KeyError, TypeError, ValueError):
        return None
    victim = raw.get("victim")
    return Event(kind, t, victim if isinstance(victim, str) else None)


def load_predictions(path: Path) -> list[Event]:
    events: list[Event] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            raw = json.loads(line)
        except json.JSONDecodeError:
            continue
        event = as_event(raw)
        if event is not None:
            events.append(event)
    return events


def load_truth(path: Path) -> tuple[list[Event], dict[str, object]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    events = [
        event
        for event in (as_event(item) for item in raw.get("events", []))
        if event is not None
    ]
    result = raw.get("result")
    return events, result if isinstance(result, dict) else {}


def _victim_key(value: str | None) -> str | None:
    return value.strip().casefold() if isinstance(value, str) and value.strip() else None


def match_kind(
    predictions: list[Event],
    truth: list[Event],
    tolerance: float,
    match_victim: bool = False,
) -> tuple[int, int, int, list[tuple[Event, Event, float]]]:
    """Greedy one-to-one nearest match within `tolerance` seconds.

    Kill-feed rows persist on screen, so the OCR onset can precede the manually
    sampled gold row. When both sides carry a victim, require the identity to
    agree; the time tolerance is then supplied by the caller.
    """
    used = [False] * len(truth)
    pairs: list[tuple[Event, Event, float]] = []
    for pred in sorted(predictions, key=lambda event: event.t):
        best: int | None = None
        best_dt = tolerance + 1.0
        pred_victim = _victim_key(pred.victim)
        for i, actual in enumerate(truth):
            if used[i]:
                continue
            if match_victim:
                actual_victim = _victim_key(actual.victim)
                if pred_victim and actual_victim and pred_victim != actual_victim:
                    continue
            dt = abs(pred.t - actual.t)
            if dt <= tolerance and dt < best_dt:
                best = i
                best_dt = dt
        if best is not None:
            used[best] = True
            pairs.append((pred, truth[best], best_dt))
    tp = len(pairs)
    return tp, len(predictions) - tp, len(truth) - tp, pairs


def _truth_count(
    result: dict[str, object],
    kind: str,
    truth_events: list[Event],
) -> tuple[int | None, str | None]:
    """Return the final count and where it came from.

    The m1129 result screen has ``deaths`` and ``splats_and_assists`` (16 =
    splats + assists), not the direct kill count.  Comparing a 12-row kill feed
    to 16 would be a 4-event "error" that is really the assist count.  Prefer a
    direct result field, then the verified event rows; never silently compare
    kills against splats+assists.
    """
    direct_key = "personal_kills" if kind == "kill" else "personal_deaths"
    value = result.get(direct_key)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value), f"result.{direct_key}"

    if kind == "death":
        value = result.get("deaths")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value), "result.deaths"
    else:
        events = [event for event in truth_events if event.kind == kind]
        if events:
            return len(events), "events"
    return None, None


def evaluate(
    predictions: list[Event],
    truth_events: list[Event],
    result: dict[str, object],
    tolerance: float = DEFAULT_TOLERANCE_S,
    kill_tolerance: float | None = None,
    death_tolerance: float | None = None,
) -> dict[str, object]:
    report: dict[str, object] = {}
    for kind in KINDS:
        pred = [event for event in predictions if event.kind == kind]
        actual = [event for event in truth_events if event.kind == kind]
        kind_tolerance = (
            kill_tolerance
            if kind == "kill" and kill_tolerance is not None
            else death_tolerance
            if kind == "death" and death_tolerance is not None
            else tolerance
        )
        # An empty truth event list means "not event-labelled", not "zero
        # events": the result totals can still be known (m0810/m0536/m0643).
        # Do not turn every prediction into a false positive in that case.
        has_event_labels = bool(actual)
        if has_event_labels:
            tp, fp, fn, pairs = match_kind(
                pred, actual, kind_tolerance, match_victim=kind == "kill"
            )
        else:
            tp, fp, fn, pairs = 0, 0, 0, []
        precision = tp / (tp + fp) if has_event_labels and tp + fp else None
        recall = tp / (tp + fn) if has_event_labels and tp + fn else None
        f1 = (
            2 * precision * recall / (precision + recall)
            if precision is not None and recall is not None and precision + recall
            else None
        )
        truth_count, truth_count_source = _truth_count(result, kind, truth_events)
        count_error = len(pred) - truth_count if truth_count is not None else None
        report[kind] = {
            "tp": tp,
            "fp": fp,
            "fn": fn,
            "precision": precision,
            "recall": recall,
            "f1": f1,
            "tolerance_s": kind_tolerance,
            "event_labels": has_event_labels,
            "pred_count": len(pred),
            "truth_count": truth_count,
            "truth_count_source": truth_count_source,
            "count_error": count_error,
            "exact_count": count_error == 0 if count_error is not None else None,
            "pairs": [
                {
                    "pred_t": pred.t,
                    "truth_t": actual.t,
                    "dt": dt,
                    "pred_victim": pred.victim,
                    "truth_victim": actual.victim,
                }
                for pred, actual, dt in pairs
            ],
        }
    return report


def _metric(value: object) -> str:
    if value is None:
        return "-"
    return f"{float(value):.3f}"


def render_markdown(report: dict[str, object]) -> str:
    lines = [
        "| match | kill P | kill R | kill F1 | kill count | death P | death R | death F1 | death count |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    matches = report.get("matches", [])
    for item in matches:
        metrics = item["metrics"]
        kill = metrics["kill"]
        death = metrics["death"]
        count = lambda value: "-" if value is None else f"{value:+d}"
        lines.append(
            f"| {item['match_id']} | {_metric(kill['precision'])} | "
            f"{_metric(kill['recall'])} | {_metric(kill['f1'])} | "
            f"{count(kill['count_error'])} | {_metric(death['precision'])} | "
            f"{_metric(death['recall'])} | {_metric(death['f1'])} | "
            f"{count(death['count_error'])} |"
        )
    aggregate = report.get("aggregate")
    if aggregate:
        lines.append("")
        lines.append(
            f"aggregate: kill TP/FP/FN "
            f"{aggregate['kill']['tp']}/{aggregate['kill']['fp']}/"
            f"{aggregate['kill']['fn']}, death TP/FP/FN "
            f"{aggregate['death']['tp']}/{aggregate['death']['fp']}/"
            f"{aggregate['death']['fn']}"
        )
    return "\n".join(lines)


def _aggregate(items: list[dict[str, object]]) -> dict[str, object]:
    aggregate: dict[str, object] = {}
    for kind in KINDS:
        total = {"tp": 0, "fp": 0, "fn": 0, "count_error": 0}
        for item in items:
            metrics = item["metrics"][kind]
            total["tp"] += metrics["tp"]
            total["fp"] += metrics["fp"]
            total["fn"] += metrics["fn"]
            if metrics["count_error"] is not None:
                total["count_error"] += metrics["count_error"]
        aggregate[kind] = total
    return aggregate


def evaluate_pair(
    pred_path: Path,
    truth_path: Path,
    match_id: str,
    tolerance: float,
    kill_tolerance: float | None = None,
    death_tolerance: float | None = None,
) -> dict[str, object]:
    predictions = load_predictions(pred_path)
    truth_events, result = load_truth(truth_path)
    return {
        "match_id": match_id,
        "metrics": evaluate(
            predictions,
            truth_events,
            result,
            tolerance,
            kill_tolerance=kill_tolerance,
            death_tolerance=death_tolerance,
        ),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pred", type=Path)
    parser.add_argument("--truth", type=Path)
    parser.add_argument("--match-id", default="match")
    parser.add_argument("--pred-dir", type=Path)
    parser.add_argument("--truth-dir", type=Path)
    parser.add_argument("--tolerance", type=float, default=DEFAULT_TOLERANCE_S)
    parser.add_argument("--kill-tolerance", type=float)
    parser.add_argument("--death-tolerance", type=float)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()

    if args.pred and args.truth:
        items = [
            evaluate_pair(
                args.pred,
                args.truth,
                args.match_id,
                args.tolerance,
                args.kill_tolerance,
                args.death_tolerance,
            )
        ]
    elif args.pred_dir and args.truth_dir:
        truth_files = sorted(args.truth_dir.glob("*.json"))
        items = []
        for truth_path in truth_files:
            match_id = truth_path.stem
            pred_path = args.pred_dir / f"{match_id}.jsonl"
            if not pred_path.exists():
                continue
            items.append(
                evaluate_pair(
                    pred_path,
                    truth_path,
                    match_id,
                    args.tolerance,
                    args.kill_tolerance,
                    args.death_tolerance,
                )
            )
    else:
        parser.error("use --pred/--truth or --pred-dir/--truth-dir")

    report = {
        "tolerance_s": args.tolerance,
        "matches": items,
        "aggregate": _aggregate(items),
    }
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(render_markdown(report))


if __name__ == "__main__":
    main()
