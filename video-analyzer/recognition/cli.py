"""Command line front-end for the Splatoon 3 UI OCR module.

Examples (run from the repository root):

  python video-analyzer/recognition/cli.py image frame.png --fields timer,feed
  python video-analyzer/recognition/cli.py frame RECORDING.mkv --at 158.0
  python video-analyzer/recognition/cli.py range RECORDING.mkv --start 60 --end 200 --fps 1 --fields timer,death,feed

The roster file is a JSON array of player names, or an object with a ``roster``
key.  Without it the kill feed still returns its raw text, but no identity.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import cv2

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

from recognition import SplatoonOCR  # noqa: E402
from recognition.video import iter_frames, read_frame  # noqa: E402

DEFAULT_FIELDS = "timer,respawn,death,feed"


def load_roster(path: str | None, match: str | None = None) -> list[str] | None:
    if not path:
        return None
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if isinstance(data, dict):
        if match and match in data:
            data = data[match]
        elif len(data) == 1:
            data = next(iter(data.values()))
        else:
            data = data.get("roster") or data.get("names")
    if not isinstance(data, list):
        raise SystemExit("roster file must contain a JSON array of names (or use --match)")
    return [str(x) for x in data]


def emit(obj: dict, out: str | None, indent: bool = False) -> None:
    text = json.dumps(obj, ensure_ascii=False, indent=2 if indent else None)
    if out:
        with open(out, "a", encoding="utf-8") as fh:
            fh.write(text + "\n")
    else:
        print(text)


def main() -> None:
    ap = argparse.ArgumentParser(description="Splatoon 3 UI OCR")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_img = sub.add_parser("image", help="OCR one full-frame image (1920x1080 or scaled)")
    p_img.add_argument("path")
    p_img.add_argument("--fields", default=DEFAULT_FIELDS)
    p_img.add_argument("--roster")
    p_img.add_argument("--match")
    p_img.add_argument("--fast", action="store_true")

    p_frame = sub.add_parser("frame", help="OCR the frame at a timestamp")
    p_frame.add_argument("video")
    p_frame.add_argument("--at", type=float, required=True)
    p_frame.add_argument("--fields", default=DEFAULT_FIELDS)
    p_frame.add_argument("--roster")
    p_frame.add_argument("--match")
    p_frame.add_argument("--fast", action="store_true")
    p_frame.add_argument("--out")
    p_frame.add_argument("--pretty", action="store_true")

    p_range = sub.add_parser("range", help="OCR a time range")
    p_range.add_argument("video")
    p_range.add_argument("--start", type=float, default=0.0)
    p_range.add_argument("--end", type=float, default=None)
    p_range.add_argument("--fps", type=float, default=1.0)
    p_range.add_argument("--fields", default=DEFAULT_FIELDS)
    p_range.add_argument("--roster")
    p_range.add_argument("--match")
    p_range.add_argument("--fast", action="store_true")
    p_range.add_argument("--out")
    p_range.add_argument("--timing", action="store_true")

    args = ap.parse_args()
    fields = [f.strip() for f in args.fields.split(",") if f.strip()]
    roster = load_roster(getattr(args, "roster", None), getattr(args, "match", None))
    ocr = SplatoonOCR()

    if args.cmd == "image":
        frame = cv2.imread(args.path)
        if frame is None:
            raise SystemExit(f"cannot read image: {args.path}")
        print(json.dumps(ocr.read_fields(frame, fields, roster, fast=args.fast), ensure_ascii=False, indent=2))
        return

    if args.cmd == "frame":
        frame = read_frame(args.video, args.at)
        t0 = time.perf_counter()
        result = ocr.read_fields(frame, fields, roster, fast=args.fast)
        result = {"t": round(args.at, 3), "fields": result}
        if getattr(args, "timing", False):
            result["elapsed_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        emit(result, args.out, indent=args.pretty)
        return

    if args.out and Path(args.out).exists():
        Path(args.out).unlink()
    n = 0
    for t, frame in iter_frames(args.video, args.start, args.end, args.fps):
        t0 = time.perf_counter()
        result = ocr.read_fields(frame, fields, roster, fast=args.fast)
        rec = {"t": round(t, 3), "fields": result}
        if getattr(args, "timing", False):
            rec["elapsed_ms"] = round((time.perf_counter() - t0) * 1000, 2)
        emit(rec, args.out)
        n += 1
    if args.out:
        print(f"wrote {n} frames to {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
