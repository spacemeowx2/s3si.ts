from __future__ import annotations

import unittest
from pathlib import Path

from temporal.annotation import MatchAnnotation
from temporal.features import FeatureEncoder
from temporal.metrics import gt_sessions
from temporal.render import NoiseConfig, render_labels, render_sequence

PACKAGE = Path(__file__).resolve().parents[1]
ANNOTATION = PACKAGE / "data" / "annotations" / "m1129.json"

CLEAN = NoiseConfig(
    dropout=0.0,
    false_positive=0.0,
    timer_dropout=0.0,
    timer_slip=0.0,
    timer_gross=0.0,
    banner_dropout=0.0,
    banner_miss=0.0,
    banner_false_positive=0.0,
    countdown_dropout=0.0,
    feed_dropout=0.0,
    feed_extra_per_s=0.0,
    overlay_dropout=0.0,
    result_false_positive=0.0,
)


class AnnotationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.annotation = MatchAnnotation.load(ANNOTATION)

    def test_segments_tile_the_recording(self) -> None:
        segments = self.annotation.segments
        self.assertEqual(segments[0].start, 0.0)
        self.assertAlmostEqual(segments[-1].end, self.annotation.duration_s)
        for left, right in zip(segments, segments[1:]):
            self.assertAlmostEqual(left.end, right.start)

    def test_gt_is_one_session(self) -> None:
        sessions = gt_sessions(self.annotation)
        self.assertEqual(len(sessions), 1)
        self.assertAlmostEqual(sessions[0].start, 64.0)
        self.assertAlmostEqual(sessions[0].end, 405.5)

    def test_known_windows(self) -> None:
        self.assertEqual(self.annotation.state_at(173.8), "live")
        self.assertEqual(self.annotation.state_at(70.0), "map")
        self.assertEqual(self.annotation.state_at(158.0), "dead")
        self.assertEqual(self.annotation.state_at(349.8), "dead_map")
        self.assertEqual(self.annotation.state_at(371.5), "finish")
        self.assertEqual(self.annotation.state_at(380.0), "result")


class RenderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.annotation = MatchAnnotation.load(ANNOTATION)
        cls.frames = render_sequence(cls.annotation, noise=CLEAN, seed=0)

    @staticmethod
    def at(frames, t):
        return next(frame for frame in frames if abs(frame.t - t) < 1e-6)

    def test_frame_rate_and_bounds(self) -> None:
        self.assertEqual(len(self.frames), 4123)
        self.assertEqual(self.frames[0].t, 0.0)
        self.assertAlmostEqual(self.frames[-1].t, 412.2)

    def test_false_reset_frame_has_no_death_evidence(self) -> None:
        frame = self.at(self.frames, 173.8)
        self.assertTrue(frame.hud.visible)
        self.assertFalse(frame.map.visible)
        self.assertFalse(frame.death_banner.visible)
        self.assertIsNotNone(frame.timer)
        self.assertGreater(frame.timer.seconds, 180)
        self.assertLess(frame.timer.seconds, 200)
        features = FeatureEncoder().encode(frame)
        self.assertEqual(features["map"], "closed")
        self.assertEqual(features["death_banner"], "none")

    def test_map_covers_banner_but_not_countdown(self) -> None:
        frame = self.at(self.frames, 349.8)
        self.assertTrue(frame.map.visible)
        self.assertIsNone(frame.death_banner)
        self.assertTrue(frame.respawn.visible)
        self.assertEqual(frame.respawn.seconds, 2)
        self.assertFalse(frame.hud.visible)

    def test_map_hides_timer(self) -> None:
        frame = self.at(self.frames, 70.0)
        self.assertTrue(frame.map.visible)
        self.assertIsNone(frame.timer)
        self.assertFalse(frame.hud.visible)

    def test_death_banner_and_countdown(self) -> None:
        frame = self.at(self.frames, 158.0)
        self.assertTrue(frame.death_banner.visible)
        self.assertTrue(frame.respawn.visible)
        self.assertEqual(frame.respawn.seconds, 4)
        self.assertTrue(frame.hud.visible)

    def test_finish_and_result(self) -> None:
        finish = self.at(self.frames, 371.5)
        self.assertTrue(finish.finish_banner.visible)
        self.assertIsNone(finish.timer)
        result = self.at(self.frames, 380.0)
        self.assertTrue(result.result_screen.visible)
        self.assertFalse(result.hud.visible)

    def test_overlay_artifact_is_an_observation_only(self) -> None:
        encoder = FeatureEncoder()
        before = self.at(self.frames, 160.5)
        at_artifact = self.at(self.frames, 173.8)
        self.assertEqual(encoder.encode(before)["overlay"], "steady")
        self.assertEqual(encoder.encode(at_artifact)["overlay"], "reset")

    def test_kill_feed_row_persists(self) -> None:
        first = self.at(self.frames, 156.0)
        later = self.at(self.frames, 157.0)
        gone = self.at(self.frames, 160.0)
        self.assertEqual(first.feed.marker, "kill")
        self.assertEqual(later.feed.marker, "kill")
        self.assertIsNone(gone.feed)

    def test_labels_include_all_states(self) -> None:
        labels = render_labels(self.annotation, self.frames)
        self.assertEqual(len(labels), len(self.frames))
        self.assertEqual(set(labels), {"idle", "live", "dead", "map", "dead_map", "finish", "result"})
        self.assertEqual(labels.count("dead") > 0, True)

    def test_render_is_deterministic(self) -> None:
        other = render_sequence(self.annotation, noise=CLEAN, seed=0)
        self.assertEqual(
            [frame.to_dict() for frame in other],
            [frame.to_dict() for frame in self.frames],
        )
        noisy_a = render_sequence(self.annotation, noise=NoiseConfig(), seed=7)
        noisy_b = render_sequence(self.annotation, noise=NoiseConfig(), seed=7)
        self.assertEqual(
            [frame.to_dict() for frame in noisy_a],
            [frame.to_dict() for frame in noisy_b],
        )


if __name__ == "__main__":
    unittest.main()
