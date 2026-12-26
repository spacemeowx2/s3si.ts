"""Unit tests for the golden-set zero-leakage guard (positive + negative)."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from golden_guard import (
    BLOCKLIST_PATH,
    HEAD_HASH_BYTES,
    assert_not_golden,
    find_golden_hits,
    load_blocklist,
)

ROOT = Path(__file__).resolve().parent
GOLDEN_MANIFEST = ROOT.parent / "eval" / "golden_clips.json"


class GoldenGuardTest(unittest.TestCase):
    def test_release_inventory_blocks_partial_and_validation_inputs(self) -> None:
        suite = json.loads((ROOT.parent / "eval/release_suite.json").read_text(encoding="utf-8"))
        hashes = load_blocklist()["hashes"]
        for role, count in (("full", 12), ("partial", 1), ("validation", 4)):
            self.assertEqual(len(suite[role]), count)
            for row in suite[role]:
                self.assertIn(row["head_1mb_sha256"], hashes)
                self.assertIn(row["truth_sha256"], hashes)

    def test_blocklist_covers_all_13_golden_clips(self) -> None:
        manifest = json.loads(GOLDEN_MANIFEST.read_text(encoding="utf-8"))
        blocklist = json.loads(BLOCKLIST_PATH.read_text(encoding="utf-8"))
        clips = manifest["clips"]
        self.assertEqual(len(clips), 13)
        self.assertEqual(len(blocklist["clips"]), 13)
        by_id = {clip["id"]: clip for clip in blocklist["clips"]}
        for clip in clips:
            self.assertIn(clip["id"], by_id)
            blocked = by_id[clip["id"]]
            expected_paths = [
                *(clip["media"].get("local") or []),
                *(clip["media"].get("lan") or []),
            ]
            for path in expected_paths:
                self.assertIn(path, blocked["paths"])
                basename = path.replace("\\", "/").rsplit("/", 1)[-1]
                self.assertIn(basename, blocked["basenames"])
                self.assertIn(basename.rsplit(".", 1)[0], blocked["stems"])

    def test_normal_training_samples_pass(self) -> None:
        samples = [
            "data_context/images/m0304_0001.png",
            "recordings/2026-11-26 03-04-28.mkv",
            {"path": "images/m1122a_0001.png", "match": "m1122a", "split": "train"},
            ["data_context/eval_manifest.jsonl", Path("video-analyzer/eval/truth/x.json")],
        ]
        self.assertEqual(find_golden_hits(samples), [])
        assert_not_golden(samples)

    def test_golden_clip_id_basename_stem_match_id_and_path_fuse(self) -> None:
        blocked_inputs = [
            "data/m1129/frame_0001.png",
            {"match": "m0536", "path": "images/0001.png"},
            "recordings/2026-11-29 07-04-37.mkv",
            "extracted/2026-11-27 05-36-09.png",
            "recordings/golden/splat-zones-zh.mkv",
            "SpaceI5-950/recordings/golden/clam-blitz-ja.mkv",
            "truth/2026-11-26_06-43-18.json",
            "golden-sz-zh",
        ]
        for sample in blocked_inputs:
            with self.subTest(sample=sample):
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    with self.assertRaises(SystemExit) as raised:
                        assert_not_golden(sample)
                self.assertEqual(raised.exception.code, 1)
                self.assertIn("GOLDEN-SET ZERO-LEAKAGE GATE", stderr.getvalue())

    def test_hash_match_blocks_renamed_golden_media_by_first_mib(self) -> None:
        with tempfile.TemporaryDirectory(prefix="golden-guard-test-") as tmp:
            tmp_path = Path(tmp)
            head = bytes((i * 37 + 11) % 256 for i in range(HEAD_HASH_BYTES))
            media = tmp_path / "innocent-train-clip.mkv"
            media.write_bytes(head + b"golden-tail")
            digest = hashlib.sha256(head).hexdigest()

            blocklist = {
                "schema_version": 1,
                "path_patterns": [],
                "clips": [
                    {
                        "id": "synthetic-golden",
                        "match_id": None,
                        "basenames": ["golden-original.mkv"],
                        "stems": ["golden-original"],
                        "paths": [],
                        "head_1mb_sha256": digest,
                    }
                ],
            }
            blocklist_path = tmp_path / "blocklist.json"
            blocklist_path.write_text(json.dumps(blocklist), encoding="utf-8")

            hits = find_golden_hits(media, blocklist_path=blocklist_path)
            self.assertTrue(any("SHA-256" in hit for hit in hits))
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                with self.assertRaises(SystemExit) as raised:
                    assert_not_golden(media, blocklist_path=blocklist_path)
            self.assertEqual(raised.exception.code, 1)
            self.assertIn("synthetic-golden", stderr.getvalue())

            # A different first MiB must not match the golden hash.
            other = tmp_path / "other-train-clip.mkv"
            other.write_bytes(b"x" + head[1:] + b"golden-tail")
            self.assertEqual(
                find_golden_hits(other, blocklist_path=blocklist_path), []
            )
            assert_not_golden(other, blocklist_path=blocklist_path)

    def test_allow_eval_only_lets_readonly_eval_read_golden_media(self) -> None:
        golden = "recordings/2026-11-29 07-04-37.mkv"
        self.assertTrue(find_golden_hits(golden))
        assert_not_golden(golden, allow_eval_only=True)


if __name__ == "__main__":
    unittest.main()
