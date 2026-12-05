from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from temporal.features import FeatureEncoder
from temporal.schema import (
    FrameObservation,
    ObservationError,
    read_jsonl,
    write_jsonl,
)


class FrameObservationTest(unittest.TestCase):
    def test_shorthands(self) -> None:
        frame = FrameObservation.from_dict(
            {
                "t": 12.5,
                "map": True,
                "death_banner": False,
                "timer": {"seconds": 287},
                "respawn": 4,
                "feed": {"marker": "kill", "victim": "Cardinal"},
                "overlay": {"kills": 3, "deaths": 1},
            }
        )
        self.assertEqual(frame.t, 12.5)
        self.assertTrue(frame.map.visible)
        self.assertFalse(frame.death_banner.visible)
        self.assertEqual(frame.timer.seconds, 287)
        self.assertEqual(frame.respawn.seconds, 4)
        self.assertEqual(frame.feed.marker, "kill")
        self.assertEqual(frame.overlay.kills, 3)

    def test_null_is_unknown_not_false(self) -> None:
        frame = FrameObservation.from_dict({"t": 1.0, "death_banner": None})
        self.assertIsNone(frame.death_banner)
        frame = FrameObservation.from_dict({"t": 1.0})
        self.assertIsNone(frame.hud)
        self.assertIsNone(frame.menu)

    def test_invalid_marker(self) -> None:
        with self.assertRaises(ObservationError):
            FrameObservation.from_dict({"t": 1.0, "feed": {"marker": "banana"}})

    def test_unknown_field_rejected(self) -> None:
        with self.assertRaises(ObservationError) as ctx:
            FrameObservation.from_dict({"t": 1.0, "score": 3})
        self.assertIn("unknown observation fields", str(ctx.exception))

    def test_jsonl_roundtrip(self) -> None:
        frames = [
            FrameObservation.from_dict(
                {"t": 0.0, "timer": 300, "hud": True, "menu": False}
            ),
            FrameObservation.from_dict({"t": 0.1, "map": True}),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "observations.jsonl"
            write_jsonl(path, frames)
            loaded = list(read_jsonl(path))
            self.assertEqual([frame.to_dict() for frame in loaded], [f.to_dict() for f in frames])
            payload = json.loads(path.read_text(encoding="utf-8").splitlines()[0])
            self.assertEqual(payload["t"], 0.0)


class FeatureEncodingTest(unittest.TestCase):
    def test_buckets(self) -> None:
        cases = {
            300: "high",
            60: "mid",
            15: "low",
            0: "zero",
        }
        for seconds, expected in cases.items():
            frame = FrameObservation.from_dict({"t": 0.0, "timer": seconds})
            self.assertEqual(FeatureEncoder().encode(frame)["timer"], expected)
        absent = FeatureEncoder().encode(
            FrameObservation.from_dict({"t": 0.0, "timer": {"visible": False}})
        )
        self.assertEqual(absent["timer"], "absent")
        unknown = FeatureEncoder().encode(FrameObservation.from_dict({"t": 0.0}))
        self.assertEqual(unknown["timer"], "unknown")

    def test_overlay_reset_is_relative_to_last_reading(self) -> None:
        encoder = FeatureEncoder()
        first = encoder.encode(
            FrameObservation.from_dict({"t": 0.0, "overlay": {"kills": 4, "deaths": 2}})
        )
        self.assertEqual(first["overlay"], "steady")
        same = encoder.encode(
            FrameObservation.from_dict({"t": 0.1, "overlay": {"kills": 4, "deaths": 2}})
        )
        self.assertEqual(same["overlay"], "steady")
        reset = encoder.encode(
            FrameObservation.from_dict({"t": 0.2, "overlay": {"kills": 0, "deaths": 0}})
        )
        self.assertEqual(reset["overlay"], "reset")
        increase = encoder.encode(
            FrameObservation.from_dict({"t": 0.3, "overlay": {"kills": 1, "deaths": 0}})
        )
        self.assertEqual(increase["overlay"], "increase")

    def test_missing_overlay_does_not_update_the_comparison(self) -> None:
        encoder = FeatureEncoder()
        encoder.encode(
            FrameObservation.from_dict({"t": 0.0, "overlay": {"kills": 4, "deaths": 2}})
        )
        encoder.encode(FrameObservation.from_dict({"t": 0.1}))
        reset = encoder.encode(
            FrameObservation.from_dict({"t": 0.2, "overlay": {"kills": 0, "deaths": 0}})
        )
        self.assertEqual(reset["overlay"], "reset")


if __name__ == "__main__":
    unittest.main()
