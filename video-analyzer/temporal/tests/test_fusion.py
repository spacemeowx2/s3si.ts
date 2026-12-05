from __future__ import annotations

import json
import unittest
from pathlib import Path

from temporal.annotation import MatchAnnotation
from temporal.evaluate import EvalConfig, fit_params, predict, render_eval_frames
from temporal.fusion import FeedTracker, OnlineFusion, decode
from temporal.metrics import evaluate_prediction
from temporal.schema import FrameObservation

PACKAGE = Path(__file__).resolve().parents[1]
ANNOTATION = PACKAGE / "data" / "annotations" / "m1129.json"


class FusionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.annotation = MatchAnnotation.load(ANNOTATION)
        cls.config = EvalConfig()
        cls.params = fit_params(cls.annotation, cls.config, meta={"protocol": "test"})
        cls.frames = render_eval_frames(cls.annotation, cls.config)
        cls.prediction = decode(
            cls.params, cls.frames, match_id="m1129", decoder="online"
        )

    def test_one_session_through_deaths_and_maps(self) -> None:
        self.assertEqual(len(self.prediction.sessions), 1)
        session = self.prediction.sessions[0]
        self.assertAlmostEqual(session.start, 64.0, delta=0.11)
        self.assertAlmostEqual(session.end, 405.4, delta=0.21)
        self.assertTrue(session.start < 70.0 < 349.8 < 371.5 < session.end)

    def test_death_episodes(self) -> None:
        starts = [death.start for death in self.prediction.deaths]
        self.assertEqual(len(starts), 3)
        for predicted, expected in zip(starts, (158.0, 347.0, 362.9)):
            self.assertAlmostEqual(predicted, expected, delta=0.11)
        self.assertTrue(all(death.session_id == 0 for death in self.prediction.deaths))

    def test_no_death_episode_at_false_reset(self) -> None:
        self.assertFalse(
            any(168.0 <= death.start <= 180.0 for death in self.prediction.deaths)
        )

    def test_kill_feed_counts(self) -> None:
        kills = [kill for kill in self.prediction.kills if kill.marker == "kill"]
        self.assertEqual(len(kills), 8)
        self.assertEqual(kills[0].victim, "Cardinal")
        self.assertEqual(kills[1].victim, "ごまあぶら〜")

    def test_metrics_pass(self) -> None:
        metrics = evaluate_prediction(self.prediction, self.annotation)
        self.assertTrue(all(metrics["checks"].values()), metrics["checks"])
        self.assertFalse(metrics["sessions"]["false_reset_at_173_8"])
        self.assertEqual(metrics["sessions"]["false_resets"], 0)

    def test_false_reset_window_can_be_held_out(self) -> None:
        window = self.annotation.window("false_reset")
        params = fit_params(
            self.annotation, self.config, exclude=window, meta={"protocol": "test-loo"}
        )
        prediction = decode(params, self.frames, match_id="m1129")
        starts = [session.start for session in prediction.sessions]
        self.assertEqual(len(starts), 1)
        self.assertFalse(any(168.0 <= start <= 180.0 for start in starts))
        self.assertEqual(len(prediction.deaths), 3)

    def test_per_frame_argmax_is_worse(self) -> None:
        argmax = decode(self.params, self.frames, match_id="m1129", decoder="argmax")
        self.assertGreater(len(argmax.sessions), 1)
        self.assertGreaterEqual(len(argmax.deaths), 4)

    def test_viterbi_agrees_on_sessions(self) -> None:
        viterbi = decode(self.params, self.frames, match_id="m1129", decoder="viterbi")
        self.assertEqual(len(viterbi.sessions), 1)
        self.assertEqual(len(viterbi.deaths), 3)

    def test_prediction_is_json_serialisable(self) -> None:
        payload = self.prediction.to_dict()
        text = json.dumps(payload, ensure_ascii=False)
        self.assertIn("sessions", text)
        self.assertEqual(payload["summary"]["sessions"], 1)

    def test_streaming_events_are_ordered(self) -> None:
        fusion = OnlineFusion(self.params, match_id="m1129")
        events = []
        for frame in self.frames:
            events.extend(fusion.step(frame).events)
        events.extend(fusion.finalize())
        types = [event["type"] for event in events]
        self.assertEqual(types.count("session_start"), 1)
        self.assertEqual(types.count("session_end"), 1)
        self.assertEqual(types.count("death_start"), 3)
        self.assertEqual(types.count("death_end"), 3)
        self.assertEqual(types.count("kill_feed"), 8)
        times = [event["t"] for event in events]
        self.assertEqual(times, sorted(times))

    def test_feed_tracker_deduplicates_a_persistent_row(self) -> None:
        tracker = FeedTracker()
        events = []
        for index in range(30):
            frame = FrameObservation.from_dict(
                {
                    "t": index * 0.1,
                    "feed": {"marker": "kill", "victim": "Cardinal"},
                }
            )
            events.extend(tracker.update(frame))
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].t, 0.0)


if __name__ == "__main__":
    unittest.main()
