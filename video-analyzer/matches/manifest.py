"""Build a match manifest from local recordings.

The manifest is intentionally path-light: it stores recording file names and
metadata, not absolute paths. Tools resolve the recording directory from
`S3SI_VIDEO_DIR`, falling back to `recordings/` at the repository root.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from fractions import Fraction
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ROOT = Path(
    os.environ.get("S3SI_VIDEO_DIR") or REPO_ROOT / "recordings"
)


def probe(path: Path) -> dict[str, object]:
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=width,height,r_frame_rate,codec_name",
            "-of",
            "json",
            str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    raw = json.loads(result.stdout)
    format_info = raw.get("format", {})
    stream = next(
        (item for item in raw.get("streams", []) if item.get("codec_name") != "aac"),
        raw.get("streams", [{}])[0] if raw.get("streams") else {},
    )
    rate = stream.get("r_frame_rate", "0/1")
    try:
        fps = float(Fraction(rate))
    except (ValueError, ZeroDivisionError):
        fps = None
    return {
        "duration_s": round(float(format_info.get("duration", 0.0)), 3),
        "width": stream.get("width"),
        "height": stream.get("height"),
        "fps": fps,
        "codec": stream.get("codec_name"),
    }


def match_id_from_name(name: str) -> str:
    return name.rsplit(".", 1)[0].replace(" ", "_")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--splatnet-dir", type=Path)
    parser.add_argument(
        "--out",
        type=Path,
        default=Path(__file__).with_name("manifest.json"),
    )
    args = parser.parse_args()

    if not args.root.is_dir():
        parser.error(f"recording directory not found: {args.root}")

    matches = []
    for path in sorted(args.root.glob("*.mkv")):
        match_id = match_id_from_name(path.name)
        splatnet = None
        if args.splatnet_dir:
            candidate = args.splatnet_dir / f"{match_id}.json"
            if candidate.exists():
                splatnet = json.loads(candidate.read_text(encoding="utf-8"))
        entry = {
            "match_id": match_id,
            "recording": path.name,
            **probe(path),
            "splatnet": splatnet,
            "result_screen": None,
        }
        matches.append(entry)
        print(f"{match_id}: {entry['duration_s']}s {entry['width']}x{entry['height']}")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({"matches": matches}, indent=2), encoding="utf-8")
    print(f"wrote {args.out} ({len(matches)} matches)")


if __name__ == "__main__":
    main()
