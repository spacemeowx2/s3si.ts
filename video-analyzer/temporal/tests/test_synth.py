from __future__ import annotations

import unittest

from temporal.annotation import MatchAnnotation
from temporal.evaluate import EvalConfig, fit_synthetic, render_eval_frames
from temporal.fusion import decode
from temporal.metrics import evaluate_prediction, gt_sessions
from temporal.render import render_labels, render_sequence
from temporal.synth import synthesize, synthesize_many


class SyntheticAnnotationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.matches = synthesize_many(12, seed_base=9000)

    def test_all_annotations_validate_and_have_one_session(self) -> None:
        for annotation in self.matches:
            annotation.validate()
            sessions = gt_sessions(annotation)
            self.assertEqual(len(sessions), 1, annotation.match_id)
            self.assertGreater(annotation.duration_s, 200.0)
            self.assertEqual(
                sum(len(segment.state) > 0 for segment in annotation.segments),
                len(annotation.segments),
            )

    def test_structural_variety(self) -> None:
        has_dead_map = any(
            any(segment.state == "dead_map" for segment in match.segments)
            for match in self.matches
        )
        resets = 0
        for match in self.matches:
            previous = None
            for reading in sorted(match.overlay_readings, key=lambda item: item.t):
                if previous is not None and reading.kills + reading.deaths < previous:
                    resets += 1
                previous = reading.kills + reading.deaths
        deaths = sum(len(match.deaths) for match in self.matches)
        kills = sum(len(match.kills) for match in self.matches)
        self.assertTrue(has_dead_map)
        self.assertGreater(resets, 0)
        self.assertGreater(deaths, 5)
        self.assertGreater(kills, 10)

    def test_render_and_decode(self) -> None:
        config = EvalConfig()
        params = fit_synthetic(config, 4, seed_base=9000)
        annotation = synthesize(9050)
        frames = render_eval_frames(annotation, config, seed=3)
        labels = render_labels(annotation, frames)
        self.assertEqual(len(frames), len(labels))
        prediction = decode(params, frames, match_id=annotation.match_id)
        metrics = evaluate_prediction(prediction, annotation)
        self.assertEqual(len(prediction.sessions), 1)
        self.assertTrue(all(metrics["checks"].values()), metrics["checks"])

    def test_synthesis_is_deterministic(self) -> None:
        first = synthesize(123)
        second = synthesize(123)
        self.assertEqual(first.to_dict(), second.to_dict())


if __name__ == "__main__":
    unittest.main()
