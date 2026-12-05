from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from temporal.cli import main


class CliTest(unittest.TestCase):
    def test_build_fit_predict_stream(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            observations = root / "observations.jsonl"
            labels = root / "labels.jsonl"
            model = root / "hmm.json"
            prediction_path = root / "prediction.json"

            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    main(
                        [
                            "build",
                            "--out",
                            str(observations),
                            "--labels",
                            str(labels),
                        ]
                    ),
                    0,
                )
                self.assertTrue(observations.exists())
                self.assertTrue(labels.exists())

                self.assertEqual(
                    main(["fit", "--out", str(model), "--synthetic", "0"]), 0
                )
                self.assertTrue(model.exists())

                self.assertEqual(
                    main(
                        [
                            "predict",
                            "--model",
                            str(model),
                            "--observations",
                            str(observations),
                            "--out",
                            str(prediction_path),
                        ]
                    ),
                    0,
                )
            payload = json.loads(prediction_path.read_text(encoding="utf-8"))
            self.assertEqual(payload["summary"]["sessions"], 1)
            self.assertEqual(payload["summary"]["deaths"], 3)
            self.assertEqual(payload["summary"]["kill_feed_kills"], 8)

            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                self.assertEqual(
                    main(
                        [
                            "stream",
                            "--model",
                            str(model),
                            "--input",
                            str(observations),
                            "--no-ready",
                        ]
                    ),
                    0,
                )
            events = [
                json.loads(line)
                for line in buffer.getvalue().splitlines()
                if line.strip()
            ]
            types = [event["type"] for event in events]
            self.assertEqual(types.count("session_start"), 1)
            self.assertEqual(types.count("death_start"), 3)
            self.assertEqual(types.count("kill_feed"), 8)
            self.assertEqual(types[-1], "eof")

    def test_stream_reports_malformed_lines(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            observations = root / "observations.jsonl"
            labels = root / "labels.jsonl"
            model = root / "hmm.json"
            with contextlib.redirect_stdout(io.StringIO()):
                main(["build", "--out", str(observations), "--labels", str(labels)])
                main(["fit", "--out", str(model), "--synthetic", "0"])
            bad = root / "bad.jsonl"
            bad.write_text('{"t": 0.0, "feed": {"marker": "banana"}}\n', encoding="utf-8")
            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                code = main(
                    [
                        "stream",
                        "--model",
                        str(model),
                        "--input",
                        str(bad),
                        "--no-ready",
                    ]
                )
            self.assertEqual(code, 2)
            event = json.loads(buffer.getvalue().strip())
            self.assertEqual(event["type"], "error")


if __name__ == "__main__":
    unittest.main()
