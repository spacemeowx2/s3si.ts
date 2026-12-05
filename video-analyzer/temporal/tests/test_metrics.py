from __future__ import annotations

import unittest
from pathlib import Path

from temporal.annotation import MatchAnnotation
from temporal.evaluate import EvalConfig, fit_params, predict
from temporal.metrics import aggregate, evaluate_prediction, match_times

PACKAGE = Path(__file__).resolve().parents[1]
ANNOTATION = PACKAGE / "data" / "annotations" / "m1129.json"


class MatchingTest(unittest.TestCase):
    def test_one_to_one_nearest(self) -> None:
        pairs, fp, fn = match_times([1.0, 2.0, 10.0], [1.5, 2.5], 1.0)
        self.assertEqual(len(pairs), 2)
        self.assertEqual(fp, [2])
        self.assertEqual(fn, [])
        self.assertAlmostEqual(pairs[0][2], 0.5)

    def test_outside_tolerance(self) -> None:
        pairs, fp, fn = match_times([1.0], [3.0], 1.0)
        self.assertEqual(pairs, [])
        self.assertEqual(fp, [0])
        self.assertEqual(fn, [0])

    def test_no_truth(self) -> None:
        pairs, fp, fn = match_times([1.0], [], 1.0)
        self.assertEqual((pairs, fp, fn), ([], [0], []))


class AggregateTest(unittest.TestCase):
    def test_pools_counts(self) -> None:
        base = {
            "sessions": {"gt": 1, "pred": 1, "false_resets": 0, "count_exact": True},
            "deaths": {"tp": 2, "fp": 0, "fn": 1},
            "kills": {"tp": 3, "fp": 1, "fn": 0},
            "frames": {"frames": 100, "exact_accuracy": 0.9},
            "checks": {"one": True},
        }
        other = {
            "sessions": {"gt": 1, "pred": 2, "false_resets": 1, "count_exact": False},
            "deaths": {"tp": 1, "fp": 1, "fn": 0},
            "kills": {"tp": 2, "fp": 0, "fn": 1},
            "frames": {"frames": 50, "exact_accuracy": 0.8},
            "checks": {"one": False},
        }
        result = aggregate([base, other])
        self.assertEqual(result["matches"], 2)
        self.assertEqual(result["deaths"]["tp"], 3)
        self.assertEqual(result["deaths"]["fp"], 1)
        self.assertEqual(result["deaths"]["fn"], 1)
        self.assertEqual(result["kills"]["tp"], 5)
        self.assertAlmostEqual(result["frames"]["exact_accuracy"], (90 + 40) / 150)
        self.assertEqual(result["sessions"]["false_resets"], 1)
        self.assertFalse(result["sessions"]["all_checks_pass"])


class RealMetricsTest(unittest.TestCase):
    def test_online_prediction_passes_all_checks(self) -> None:
        annotation = MatchAnnotation.load(ANNOTATION)
        config = EvalConfig()
        params = fit_params(annotation, config)
        prediction, _ = predict(annotation, params, config)
        metrics = evaluate_prediction(prediction, annotation)
        self.assertTrue(all(metrics["checks"].values()), metrics["checks"])
        self.assertEqual(metrics["deaths"]["gt"], 3)
        self.assertEqual(metrics["kills"]["gt"], 8)
        self.assertEqual(metrics["sessions"]["false_resets"], 0)
        self.assertFalse(metrics["sessions"]["false_reset_at_173_8"])
        self.assertIn("annotated_deaths", metrics["coverage"])


if __name__ == "__main__":
    unittest.main()
