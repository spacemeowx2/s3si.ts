# recognition — Splatoon 3 UI OCR

Small, self-contained OCR module for the fields the recognition stack needs:
battle timer, respawn countdown, death message, kill feed, result judgement,
8-player result table and (best-effort) banner `#id`.

It is independent of the legacy `live` scene/ROI models. Runtime dependencies
are `numpy`, `opencv-python` and `onnxruntime`; the models are vendored under
`models/` and total about 30 MB.

## Quick start

```python
import sys
sys.path.insert(0, "video-analyzer")
from recognition import SplatoonOCR

ocr = SplatoonOCR()
frame = ...  # BGR numpy array, 1920x1080 (other sizes are scaled by normalized ROI)

print(ocr.timer(frame).mmss)                  # "3:29"
print(ocr.respawn(frame).seconds)             # 4
print(ocr.death(frame).value)                 # "鱼雷"
print(ocr.killfeed(frame, roster=[...], fast=True))
print(ocr.judgement(frame))                   # WIN/LOSE, counts, points
print(ocr.result_table(frame, roster=[...]))  # 8 names + points + team
print(ocr.banner_id(plate_crop))              # "#1945" (best effort)
```

`ocr.read_fields(frame, fields, roster, fast=False)` returns a JSON-ready dict
for any subset of `timer`, `respawn`, `death`, `feed`, `judgement`, `table`.

Roster = the 8 player names from SplatNet or the detailed result table. The kill
feed and result table are only reliable with a roster (closed-set CTC); raw
result-table names are 37.5% exact, 95.8% with the roster.

## CLI

```powershell
# One frame at a timestamp
python video-analyzer/recognition/cli.py frame "recording.mkv" --at 158.0 `
  --fields timer,respawn,death,feed `
  --roster video-analyzer/recognition/gold/rosters.json --match m1129 --pretty

# A range, one JSONL record per sampled frame
python video-analyzer/recognition/cli.py range "recording.mkv" --start 150 --end 170 `
  --fps 2 --fields timer,respawn,death --out out/ocr_150_170.jsonl

# One full-frame image
python video-analyzer/recognition/cli.py image frame.png --fields timer
```

## API stability

Public methods: `timer`, `respawn`, `death`, `killfeed`, `judgement`,
`result_table`, `banner`, `banner_id`, `read_fields`. `fast=True` is available
on `killfeed` and `result_table`; it uses only the Japanese v4 head, which cuts
the feed from ~150 ms to ~71 ms with no loss on the 18-row gold set.

## Evaluation

```powershell
# Full report: module metrics + RapidOCR baseline + failure HTML
python video-analyzer/recognition/eval_gold.py

# Quick module-only iteration
python video-analyzer/recognition/eval_gold.py --no-baseline
```

Outputs:

- `gold/eval_report.json` — module results/latency/samples/failures + baseline
  results/latency.
- `docs/ocr-failures.html` — metrics, latency, failure cards, excluded crops.

Gold-set construction, metrics, failure analysis and latency guidance are in
[`docs/ocr-eval.md`](../../docs/ocr-eval.md).

## Models

| file                                                   | purpose                                               |
| ------------------------------------------------------ | ----------------------------------------------------- |
| `models/ch_PP-OCRv3_rec.onnx` + `ch_dict.txt`          | Chinese/digits CTC head                               |
| `models/japan_PP-OCRv4_rec.onnx` + `japan_dict.txt`    | Japanese names CTC head                               |
| `models/japan_PP-OCRv3_rec.onnx` + `japan_v3_dict.txt` | second Japanese head for the offline ensemble         |
| `models/timer_digits.onnx`                             | 3.5 KB digit classifier for the stylised timer glyphs |

The digit classifier is trained from `gold/digits/` by `tools/build_digits.py` +
`tools/train_digits.py` (PyTorch, training only). `tools/eval_timer_lomo.py`
retrains by leave-one-match-out and reports 144/144 timer crops correct.

## Notes

- Timers are ~1 ms; run them freely. Respawn/death/feed are trigger-only (death
  window / changed row), not every frame.
- The result table is ~1.1 s and is a once-per-match offline read.
- Banner `#id` is 5/6 on the gold set; it is 10–14 px and can be faint/occluded.
  Use names for identity.
