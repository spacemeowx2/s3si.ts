from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import numpy as np

from temporal.annotation import MatchAnnotation
from temporal.hmm import HMMParams, LabeledSequence
from temporal.render import NoiseConfig, render_labels, render_sequence

PACKAGE = Path(__file__).resolve().parents[1]
ANNOTATION = PACKAGE / "data" / "annotations" / "m1129.json"


def _training_sequence() -> LabeledSequence:
    annotation = MatchAnnotation.load(ANNOTATION)
    frames = render_sequence(annotation, noise=NoiseConfig(), seed=71)
    return LabeledSequence(frames, render_labels(annotation, frames), "m1129")


class HMMTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.params = HMMParams.fit([_training_sequence()], meta={"test": True})
        cls.sequence = _training_sequence()

    def test_probability_tables_are_normalised(self) -> None:
        self.assertTrue(np.allclose(self.params.start.sum(), 1.0))
        self.assertTrue(np.allclose(self.params.trans.sum(axis=1), 1.0))
        for name, table in self.params.emissions.items():
            self.assertTrue(np.allclose(table.sum(axis=1), 1.0), name)

    def test_transition_smoothing_keeps_unseen_transitions_possible(self) -> None:
        index = {state: i for i, state in enumerate(self.params.states)}
        # A mid-battle quit is not in the labels but must keep a non-zero floor.
        self.assertGreater(self.params.trans[index["live"], index["idle"]], 0.0)
        self.assertLess(self.params.trans[index["live"], index["idle"]], 1e-4)

    def test_fractional_power_matches_repeated_multiplication(self) -> None:
        step = self.params.advance(0.1)
        self.assertTrue(np.allclose(step, self.params.trans))
        twice = self.params.advance(0.2)
        self.assertTrue(np.allclose(twice, self.params.trans @ self.params.trans))
        half = self.params.advance(0.05)
        # The half-step uses an eigendecomposition and row renormalisation;
        # it is intentionally approximate, not an exact matrix square root.
        self.assertTrue(np.allclose(half @ half, self.params.trans, atol=1e-3))
        self.assertTrue(np.allclose(half.sum(axis=1), 1.0))

    def test_forward_is_causal_and_normalised(self) -> None:
        frames = self.sequence.frames[:600]
        posteriors = self.params.forward(frames)
        self.assertEqual(posteriors.shape, (600, len(self.params.states)))
        self.assertTrue(np.allclose(posteriors.sum(axis=1), 1.0))
        # A prefix must produce the same posterior at the prefix end.
        prefix = self.params.forward(frames[:300])[-1]
        full = posteriors[299]
        self.assertTrue(np.allclose(prefix, full, atol=1e-10))

    def test_viterbi_path_is_valid(self) -> None:
        frames = self.sequence.frames[:600]
        path = self.params.viterbi(frames)
        self.assertEqual(path.shape, (600,))
        self.assertTrue(np.all((path >= 0) & (path < len(self.params.states))))

    def test_save_load_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "hmm.json"
            self.params.save(path)
            loaded = HMMParams.load(path)
        self.assertTrue(np.allclose(loaded.trans, self.params.trans))
        self.assertTrue(np.allclose(loaded.start, self.params.start))
        for name, table in self.params.emissions.items():
            self.assertTrue(np.allclose(loaded.emissions[name], table), name)
        self.assertEqual(loaded.meta["test"], True)

    def test_overlay_reset_is_not_a_session_signal(self) -> None:
        # The learned probability of a counter reset while live is small; the
        # model can still see resets in synthetic matches, so it is not zero.
        reset_live = self.params.emission_row("overlay", "live")["reset"]
        self.assertLess(reset_live, 0.01)
        self.assertGreaterEqual(reset_live, 0.0)


if __name__ == "__main__":
    unittest.main()
