"""Convert temporal-module predictions and annotations to event-eval formats."""

from __future__ import annotations

import argparse
import json
from pathlib import Path


def prediction_events(payload: dict) -> list[dict]:
    events: list[dict] = []
    for death in payload.get("deaths", []):
        events.append({"event": "death", "t": float(death["start"])})
    for kill in payload.get("kills", []):
        events.append(
            {
                "event": "kill",
                "t": float(kill["t"]),
                "victim": kill.get("victim"),
            }
        )
    return sorted(events, key=lambda item: item["t"])


def annotation_truth(annotation: dict, match_id: str | None) -> dict:
    events: list[dict] = []
    for death in annotation.get("deaths", []):
        # The video-only detector can only see the death UI, not the hit.
        t = death.get("t_ui", death.get("t_hit"))
        if t is not None:
            events.append({"event": "death", "t": float(t)})
    for kill in annotation.get("kills", []):
        events.append(
            {
                "event": "kill",
                "t": float(kill["t"]),
                "victim": kill.get("victim"),
            }
        )
    scope = annotation.get("scope", {})
    return {
        "match_id": match_id or annotation.get("match_id", "match"),
        "source": "temporal annotation; annotated subset only",
        "annotated_subset": True,
        "scope": scope,
        "result": {},
        "events": sorted(events, key=lambda item: item["t"]),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--prediction", type=Path)
    parser.add_argument("--annotation", type=Path)
    parser.add_argument("--match-id")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()

    if bool(args.prediction) == bool(args.annotation):
        parser.error("use exactly one of --prediction or --annotation")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    if args.prediction:
        payload = json.loads(args.prediction.read_text(encoding="utf-8"))
        lines = [
            json.dumps(event, ensure_ascii=False)
            for event in prediction_events(payload)
        ]
        args.out.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"wrote {args.out} ({len(lines)} events)")
    else:
        annotation = json.loads(args.annotation.read_text(encoding="utf-8"))
        truth = annotation_truth(annotation, args.match_id)
        args.out.write_text(
            json.dumps(truth, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        print(f"wrote {args.out} ({len(truth['events'])} events)")


if __name__ == "__main__":
    main()
