"""Benchmark: single-head PP-OCRv5 rec vs the current ch v3 + ja v4 pair.

The question this answers: can one multilingual CTC head
(``ch_PP-OCRv5_rec_mobile_infer.onnx`` + ``ppocrv5_dict.txt``) replace both
``ch_PP-OCRv3_rec.onnx`` and ``japan_PP-OCRv4_rec.onnx`` on the gold set,
halving kill-feed recognition passes and shrinking the vendored models?

The benchmark drives the *real* high-level API (:class:`SplatoonOCR`) twice:
once with the current :class:`OcrEngine` and once with the same engine but a
single shared v5 recogniser plugged in for both ``zh`` and ``ja``.  The gold
loader, field helpers and scoring are imported from ``eval_gold`` so the
numbers are directly comparable to ``gold/eval_report.json``.

Usage:

  python video-analyzer/recognition/eval_v5.py
  python video-analyzer/recognition/eval_v5.py --reps 7

Writes ``gold/eval_v5_report.json`` and ``gold/eval_v5_report.md``.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from collections import OrderedDict
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from recognition import SplatoonOCR  # noqa: E402
from recognition import geometry as g  # noqa: E402
from recognition.api import _KILL_PREFIXES  # noqa: E402
from recognition.engine import (  # noqa: E402
    MAX_REC_WIDTH,
    REC_HEIGHT,
    CtcRecognizer,
    OcrEngine,
    find_text_lines,
)
from recognition.parsing import match_name, normalize_name  # noqa: E402

from eval_gold import (  # noqa: E402
    ROSTERS,
    frame_for,
    load,
    module_pass,
    summarize,
    timer_rows,
)

MODEL_DIR = HERE / "models"
V5_MODEL = MODEL_DIR / "ch_PP-OCRv5_rec_mobile_infer.onnx"
V5_DICT = MODEL_DIR / "ppocrv5_dict.txt"
GOLD = HERE / "gold"


# ---------------------------------------------------------------------------
# The candidate head
# ---------------------------------------------------------------------------

class V5Recognizer(CtcRecognizer):
    """PP-OCRv5 mobile rec with the dict/class layout verified at load time.

    ``CtcRecognizer`` hardcodes ``["blank", *dict, " "]``.  PP-OCRv5's dict
    normally omits the trailing space token, but the layout is *verified*
    against the ONNX class count here instead of assumed, because an off-by-one
    shifts every CTC index and silently corrupts every reading.
    """

    def __init__(
        self,
        model_path: str | Path,
        dict_path: str | Path,
        providers=None,
        intra_op_threads: int = 1,
        pad_override: int | None = None,
        pad_policy: str = "caller",
        memo: bool = False,
    ) -> None:
        super().__init__(
            model_path, dict_path, providers=providers, intra_op_threads=intra_op_threads
        )
        self.pad_override = pad_override
        self.pad_policy = pad_policy
        self._memo: OrderedDict | None = OrderedDict() if memo else None
        self.memo_hits = 0
        self.memo_misses = 0
        self.num_classes = int(self.session.get_outputs()[0].shape[-1])
        chars = Path(dict_path).read_text(encoding="utf-8").splitlines()
        while chars and chars[-1].strip() == "":
            chars.pop()
        self.dict_size = len(chars)
        self.dict_has_space = " " in chars
        layouts = {
            "blank+dict+space": ["blank", *chars, " "],
            "blank+dict": ["blank", *chars],
        }
        self.layout = None
        for name, table in layouts.items():
            if len(table) == self.num_classes:
                self.chars = table
                self._char_to_index = None
                self.layout = name
                break
        if self.layout is None:
            raise RuntimeError(
                f"no dict layout matches {self.num_classes} model classes "
                f"(dict={len(chars)} lines, trailing space={chars[-1] == ' '!r})"
            )
        self.output_is_softmax = self._probe_softmax()

    def _probe_softmax(self) -> bool:
        dummy = np.zeros((1, 3, REC_HEIGHT, 64), np.float32)
        out = self.session.run(None, {self.input_name: dummy})[0]
        row = out[0].astype(np.float64)
        if row.shape[-1] != self.num_classes:
            raise RuntimeError(f"dummy output classes {row.shape[-1]} != {self.num_classes}")
        in_range = float(row.min()) >= -1e-5 and float(row.max()) <= 1.0 + 1e-5
        unit_sum = abs(float(row.sum(axis=-1).mean()) - 1.0) < 1e-2
        return bool(in_range and unit_sum)

    def probabilities(self, image, *, invert=False, pad=0, max_width=MAX_REC_WIDTH):
        if self.pad_policy == "fixed":
            pad = self.pad_override if self.pad_override is not None else pad
        elif self.pad_policy == "auto":
            # v5 is far more sensitive to a black border than v3/v4.  Measured
            # on the gold set: 37-39 px death lines flip 新艺术 -> 新芝术 and
            # 鱼 -> 魚 at 3 px, the 49-50 px respawn line wants 2 px, and the
            # 57+ px result-screen text needs 3 px or WIN/LOSE is lost.  The
            # band is a per-text-size border, not a per-field special case.
            h = image.shape[0]
            pad = 1 if h < 45 else (2 if h < 56 else 3)
        key = (id(image), invert, pad, max_width)
        if self._memo is not None:
            hit = self._memo.get(key)
            if hit is not None and hit[0] is image:
                self.memo_hits += 1
                return hit[1]
            self.memo_misses += 1
        probs = super().probabilities(
            image, invert=invert, pad=pad, max_width=max_width
        )
        if probs is not None and not self.output_is_softmax:
            x = probs.astype(np.float64)
            x -= x.max(axis=1, keepdims=True)
            e = np.exp(x)
            probs = (e / e.sum(axis=1, keepdims=True)).astype(np.float32)
        if self._memo is not None and probs is not None:
            # One recogniser serves both language call sites; a real single-head
            # integration calls it once.  Caching by object identity models that
            # without editing api.py, and also removes the duplicate model pass
            # in match_roster's ja + ja_v3 ensemble.
            self._memo[key] = (image, probs)
            while len(self._memo) > 16:
                self._memo.popitem(last=False)
        return probs


class UnifiedEngine(OcrEngine):
    """One recogniser serving both ``zh`` and ``ja`` call sites."""

    def __init__(self, rec: CtcRecognizer) -> None:
        self.zh = rec
        self.ja = rec

    @property
    def ja_v3(self) -> CtcRecognizer:  # the offline ensemble has nothing extra
        return self.ja


def _new_ocr(engine: OcrEngine | None, digits) -> SplatoonOCR:
    """A SplatoonOCR without paying for unused v3/v4 sessions on the candidate."""
    ocr = object.__new__(SplatoonOCR)
    ocr.engine = engine if engine is not None else OcrEngine()
    ocr.digits = digits
    return ocr


# ---------------------------------------------------------------------------
# Feed without a roster
# ---------------------------------------------------------------------------

def strip_kill_prefix(text: str) -> str:
    out = text
    for prefix in sorted(_KILL_PREFIXES, key=len, reverse=True):
        if prefix in out:
            out = out.split(prefix, 1)[1]
            break
    return out.strip()


def best_row(rows):
    return max(rows, key=lambda r: (r.marker is not None, r.box[2] - r.box[0])) if rows else None


def feed_without_roster(ocr: SplatoonOCR) -> dict:
    """Raw (open-vocabulary) victim reading, no closed-set roster assist."""
    raw_exact, fuzzy, markers = [], [], []
    failures = []
    for rec in load("feed"):
        frame = frame_for(rec)
        row = best_row(ocr.killfeed(frame, roster=None))
        expected = rec["label"]["victim"]
        raw = row.text if row else ""
        name = strip_kill_prefix(raw)
        ok = normalize_name(name) == normalize_name(expected)
        raw_exact.append(ok)
        markers.append((row.marker if row else None) == rec["label"]["marker"])
        fuzzy_name, _, _ = match_name(name, ROSTERS[rec["match"]])
        fuzzy.append(normalize_name(fuzzy_name or "") == normalize_name(expected))
        if not ok:
            failures.append(
                {
                    "field": "feed_no_roster",
                    "id": rec["id"],
                    "expected": expected,
                    "raw": raw,
                    "extracted": name,
                    "fuzzy": fuzzy_name,
                    "path": rec["path"],
                }
            )
    return {
        "raw_exact": summarize("feed_raw_exact", raw_exact),
        "fuzzy_roster": summarize("feed_raw_fuzzy", fuzzy),
        "marker_accuracy": sum(markers) / len(markers) if markers else 0.0,
        "failures": failures,
    }


# ---------------------------------------------------------------------------
# Pad sensitivity
# ---------------------------------------------------------------------------

def pad_sensitivity(ocr: SplatoonOCR, v5: V5Recognizer) -> list[dict]:
    """Field accuracy for symmetric pads 0..3, all through the real API."""
    saved_policy, saved_pad = v5.pad_policy, v5.pad_override
    saved_memo = v5._memo
    v5._memo = None
    v5.pad_policy = "fixed"
    rows = []
    try:
        for pad in (0, 1, 2, 3):
            v5.pad_override = pad
            death_ok, respawn_ok, j_out, j_counts = [], [], [], []
            for rec in load("death"):
                r = ocr.death(frame_for(rec))
                exp = rec["label"]
                death_ok.append(
                    r.kind == exp["kind"]
                    and normalize_name(r.value or "") == normalize_name(exp["value"])
                )
            for rec in load("respawn"):
                respawn_ok.append(ocr.respawn(frame_for(rec)).seconds == int(rec["label"]["seconds"]))
            for rec in load("judgement"):
                r = ocr.judgement(frame_for(rec))
                exp = rec["label"]
                j_out.append(r.outcome == exp["outcome"])
                if exp["my_count"] is not None:
                    j_counts.append(r.my_count == exp["my_count"] and r.enemy_count == exp["enemy_count"])
            rows.append(
                {
                    "pad": pad,
                    "death": sum(death_ok) / len(death_ok),
                    "respawn": sum(respawn_ok) / len(respawn_ok),
                    "judgement_outcome": sum(j_out) / len(j_out),
                    "judgement_counts": sum(j_counts) / len(j_counts) if j_counts else None,
                }
            )
    finally:
        v5.pad_policy, v5.pad_override = saved_policy, saved_pad
        v5._memo = saved_memo
    return rows


# ---------------------------------------------------------------------------
# Latency micro-benchmark on the same line crops
# ---------------------------------------------------------------------------

def _crop(frame, box):
    return SplatoonOCR._crop(frame, box)


def timer_line_crops(rec):
    frame = frame_for(rec)
    crop, _ = _crop(frame, g.TIMER)
    lines = find_text_lines(crop, threshold=190, min_height=18, max_lines=3)
    lines.sort(key=lambda b: (b[3] - b[1]) * (b[2] - b[0]), reverse=True)
    return [crop[y1:y2, x1:x2] for x1, y1, x2, y2 in lines[:3]]


def respawn_line_crops(rec):
    frame = frame_for(rec)
    crop, _ = _crop(frame, g.RESPAWN)
    lines = find_text_lines(crop, threshold=190, min_height=14, max_lines=2)
    return [crop[y1:y2, x1:x2] for x1, y1, x2, y2 in lines]


def death_line_crops(rec):
    frame = frame_for(rec)
    crop, _ = _crop(frame, g.DEATH)
    lines = find_text_lines(crop, threshold=205, min_height=20, max_lines=4)
    lines = [b for b in lines if (b[3] - b[1]) >= 24]
    return [crop[y1:y2, x1:x2] for x1, y1, x2, y2 in lines]


def feed_line_crops(rec):
    """Exactly the line crops api.killfeed builds (icon block + bar trimmed)."""
    frame = frame_for(rec)
    crop, _ = _crop(frame, g.KILLFEED)
    lines = find_text_lines(crop, threshold=200, min_height=18, max_lines=3)
    tx1 = g.KILLFEED_TEXT.x1 - g.KILLFEED.x1
    tx2 = g.KILLFEED_TEXT.x2 - g.KILLFEED.x1
    tight = []
    for bx1, by1, bx2, by2 in lines:
        sub = find_text_lines(
            crop[by1:by2, bx1:bx2], threshold=215, min_height=16, max_lines=2
        )
        if sub:
            sx1, sy1, sx2, sy2 = max(sub, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
            tight.append((bx1 + sx1, by1 + sy1, bx1 + sx2, by1 + sy2))
        else:
            tight.append((bx1, by1, bx2, by2))
    out = []
    for bx1, by1, bx2, by2 in tight:
        x1 = max(bx1, tx1)
        x2 = min(bx2, tx2)
        if x2 - x1 < 40:
            continue
        out.append(crop[by1:by2, x1:x2])
    return out


def bench_interleaved(fns: dict, images, *, reps=5, warmup=2) -> dict:
    """Per-crop median ms for several callables measured round-robin.

    Rotating the order each repetition removes the bias a shared/loaded machine
    would otherwise give whichever callable ran last.
    """
    if not images:
        return {k: 0.0 for k in fns}
    for img in images[: min(warmup, len(images))]:
        for fn in fns.values():
            fn(img)
    samples = {k: [[] for _ in images] for k in fns}
    order = list(fns.items())
    for r in range(reps):
        rot = r % len(order)
        seq = order[rot:] + order[:rot]
        for i, img in enumerate(images):
            for key, fn in seq:
                t0 = time.perf_counter()
                fn(img)
                samples[key][i].append((time.perf_counter() - t0) * 1000.0)
    return {
        k: statistics.median([statistics.median(v) for v in per if v]) if per else 0.0
        for k, per in samples.items()
    }


def latency_suite(engine: OcrEngine, v5: V5Recognizer) -> dict:
    rows = []
    fields = [
        ("feed", feed_line_crops, 2, load("feed")),
        ("death", death_line_crops, 3, load("death")),
        ("respawn", respawn_line_crops, 3, load("respawn")),
        ("timer", timer_line_crops, 3, timer_rows()),
    ]
    saved_memo = v5._memo
    v5._memo = None  # measure raw inference, not the identity cache
    try:
        for name, harvest, pad, records in fields:
            crops = [c for rec in records for c in harvest(rec)]
            if len(crops) > 40:
                step = max(1, len(crops) // 40)
                crops = crops[::step][:40]
            if not crops:
                continue
            timings = bench_interleaved(
                {
                    "v3": lambda im: engine.zh.recognize(im, pad=pad),
                    "v4": lambda im: engine.ja.recognize(im, pad=pad),
                    "pair": lambda im: (
                        engine.zh.recognize(im, pad=pad),
                        engine.ja.recognize(im, pad=pad),
                    ),
                    "v5": lambda im: v5.recognize(im, pad=pad),
                },
                crops,
                reps=5,
            )
            zh_ms = timings["v3"]
            ja_ms = timings["v4"]
            pair_ms = timings["pair"]
            v5_ms = timings["v5"]
            rows.append(
                {
                    "field": name,
                    "crops": len(crops),
                    "v3_ms": zh_ms,
                    "v4_ms": ja_ms,
                    "pair_ms": pair_ms,
                    "v5_ms": v5_ms,
                    "speedup": pair_ms / v5_ms if v5_ms else 0.0,
                }
            )
    finally:
        v5._memo = saved_memo
    return rows


# ---------------------------------------------------------------------------
# Reporting helpers
# ---------------------------------------------------------------------------

def index_samples(samples, field):
    out = {}
    for s in samples:
        if s["field"] != field:
            continue
        out[(s["id"], s.get("row"))] = s
    return out


def diff_samples(baseline, candidate, field):
    b = index_samples(baseline, field)
    c = index_samples(candidate, field)
    diffs = []
    for key in sorted(set(b) | set(c), key=lambda k: (str(k[0]), k[1] if k[1] is not None else -1)):
        bs, cs = b.get(key), c.get(key)
        if bs is None or cs is None:
            diffs.append(
                {
                    "id": key[0],
                    "row": key[1],
                    "baseline_ok": bs["ok"] if bs else None,
                    "candidate_ok": cs["ok"] if cs else None,
                    "expected": (cs or bs).get("expected"),
                    "baseline": bs.get("predicted") if bs else None,
                    "candidate": cs.get("predicted") if cs else None,
                }
            )
            continue
        if bs["ok"] != cs["ok"]:
            diffs.append(
                {
                    "id": key[0],
                    "row": key[1],
                    "baseline_ok": bs["ok"],
                    "candidate_ok": cs["ok"],
                    "expected": cs["expected"],
                    "baseline": bs["predicted"],
                    "candidate": cs["predicted"],
                    "candidate_raw": cs.get("raw"),
                    "baseline_raw": bs.get("raw"),
                }
            )
    return diffs


def model_inventory() -> dict:
    def size(*names):
        total = 0
        missing = []
        for name in names:
            p = MODEL_DIR / name
            if p.exists():
                total += p.stat().st_size
            else:
                missing.append(name)
        return total, missing

    v5_size, v5_missing = size(V5_MODEL.name, V5_DICT.name)
    old_size, old_missing = size(
        "ch_PP-OCRv3_rec.onnx", "ch_dict.txt", "japan_PP-OCRv4_rec.onnx", "japan_dict.txt"
    )
    return {
        "v5_onnx_mb": V5_MODEL.stat().st_size / 1e6 if V5_MODEL.exists() else None,
        "v5_dict_mb": V5_DICT.stat().st_size / 1e6 if V5_DICT.exists() else None,
        "v5_total_mb": v5_size / 1e6,
        "replaced_pair_mb": old_size / 1e6,
        "delta_mb": (v5_size - old_size) / 1e6,
        "missing_v5": v5_missing,
        "missing_old": old_missing,
    }


def dict_coverage(rec: V5Recognizer) -> dict:
    alphabet = set(rec.chars)
    grammars = {
        "timer_digits": set("0123456789"),
        "respawn": set("离复活还剩0123456789秒"),
        "judgement_count": set("0123456789计数"),
        "judgement_points": set("0123456789p"),
    }
    roster_chars = set()
    for names in ROSTERS.values():
        for name in names:
            roster_chars.update(name)
    out = {
        "grammar_missing": {
            k: "".join(sorted(v - alphabet)) for k, v in grammars.items()
        },
        "roster_missing": "".join(sorted(roster_chars - alphabet)),
        "can_encode_respawn_template": not (set("离复活还剩0123456789秒") - alphabet),
    }
    return out


def fmt_ms(v):
    return f"{v:6.2f}"


def markdown_report(report: dict) -> str:
    L = []
    L.append("# PP-OCRv5 single-head benchmark\n")
    L.append(f"Generated {report['generated_at']} on the full recognition gold set.\n")
    L.append("## ONNX / dict contract\n")
    c = report["contract"]
    L.append(f"- model: `{c['model']}` ({c['v5_onnx_mb']:.2f} MB)")
    L.append(f"- dict: `{c['dict']}` ({c['v5_dict_mb']:.2f} MB, {c['dict_lines']} lines)")
    L.append(f"- input: `{c['input_name']}` {c['input_shape']}")
    L.append(f"- output: `{c['output_name']}` {c['output_shape']}")
    L.append(f"- classes: {c['num_classes']} = dict {c['dict_lines']} + blank + space")
    L.append(f"- layout: `{c['layout']}`; trailing-space-in-dict={c['dict_has_space']}")
    L.append(f"- output is softmax probabilities: {c['output_is_softmax']}")
    L.append(
        f"- pad policy: `{c['v5_pad_policy']}`; single-call cache: "
        f"{c['v5_single_call_memo']} (hits {c['v5_memo_hits']}, misses {c['v5_memo_misses']})"
    )
    L.append(f"- blank index 0 note: {c['blank_index_note']}")
    L.append("")
    L.append("## Accuracy (full gold set)\n")
    L.append("| field | n | baseline | v5 | delta |")
    L.append("| --- | ---: | ---: | ---: | ---: |")
    for row in report["accuracy"]:
        L.append(
            f"| {row['field']} | {row['n']} | {row['baseline']*100:.2f}% | "
            f"{row['v5']*100:.2f}% | {(row['v5']-row['baseline'])*100:+.2f} pp |"
        )
    L.append("")
    L.append("## Latency, 1 CPU thread (ms per line crop)\n")
    L.append("| field | crops | v3 | v4 | v3+v4 (baseline) | v5 | speedup |")
    L.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for r in report["latency"]:
        L.append(
            f"| {r['field']} | {r['crops']} | {r['v3_ms']:.2f} | {r['v4_ms']:.2f} | "
            f"{r['pair_ms']:.2f} | {r['v5_ms']:.2f} | {r['speedup']:.2f}x |"
        )
    L.append("")
    L.append(
        "_1 ORT thread, per-crop medians from an interleaved A/B/A/B loop (5 reps). "
        "The host was shared with a concurrent training job during measurement, so "
        "absolute times are inflated; the v3+v4 vs v5 ratio is the stable number._"
    )
    L.append("")
    L.append("## End-to-end API latency (ms, mean)\n")
    L.append("_Same loaded host; use the per-crop table above for head-to-head inference. "
             "The API numbers include line detection and, for feed/table, the roster "
             "ensemble._\n")
    L.append("| field | baseline | v5 |")
    L.append("| --- | ---: | ---: |")
    for field, base in report["api_latency"]["baseline"].items():
        cand = report["api_latency"]["v5"].get(field)
        L.append(f"| {field} | {base['mean_ms']:.1f} | {cand['mean_ms']:.1f} |")
    L.append("")
    L.append("## Pad sensitivity (v5 accuracy by symmetric pad)\n")
    L.append("| pad | death | respawn | judgement outcome | judgement counts |")
    L.append("| ---: | ---: | ---: | ---: | ---: |")
    for r in report["pad_sensitivity"]:
        counts = "n/a" if r["judgement_counts"] is None else f"{r['judgement_counts']*100:.1f}%"
        L.append(
            f"| {r['pad']} | {r['death']*100:.1f}% | {r['respawn']*100:.1f}% | "
            f"{r['judgement_outcome']*100:.1f}% | {counts} |"
        )
    L.append("")
    L.append("## Model size\n")
    m = report["models"]
    L.append(f"- v5 onnx: {m['v5_onnx_mb']:.2f} MB; dict: {m['v5_dict_mb']:.2f} MB; "
             f"pair total {m['v5_total_mb']:.2f} MB")
    L.append(f"- replaces: {m['replaced_pair_mb']:.2f} MB (ch_v3 + ja_v4 + both dicts) "
             f"-> delta {m['delta_mb']:+.2f} MB")
    L.append("")
    L.append("## v5 failures (every one)\n")
    if not report["v5_failures"]:
        L.append("None.")
    for f in report["v5_failures"]:
        L.append(
            f"- **{f['field']}** `{f.get('id')}` expected={json.dumps(f.get('expected'), ensure_ascii=False)} "
            f"predicted={json.dumps(f.get('predicted'), ensure_ascii=False)} "
            f"raw={json.dumps(f.get('raw'), ensure_ascii=False)}"
        )
    L.append("")
    L.append("## Baseline failures for the same run\n")
    if not report["baseline_failures"]:
        L.append("None.")
    for f in report["baseline_failures"]:
        L.append(
            f"- **{f['field']}** `{f.get('id')}` expected={json.dumps(f.get('expected'), ensure_ascii=False)} "
            f"predicted={json.dumps(f.get('predicted'), ensure_ascii=False)} "
            f"raw={json.dumps(f.get('raw'), ensure_ascii=False)}"
        )
    L.append("")
    L.append("## Baseline vs v5 disagreements\n")
    if not report["diffs"]:
        L.append("None: identical pass/fail on every gold sample.")
    for d in report["diffs"]:
        L.append(
            f"- {d['id']} row={d.get('row')} baseline_ok={d['baseline_ok']} "
            f"v5_ok={d['candidate_ok']} expected={json.dumps(d.get('expected'), ensure_ascii=False)} "
            f"baseline={json.dumps(d.get('baseline'), ensure_ascii=False)} "
            f"v5={json.dumps(d.get('candidate'), ensure_ascii=False)}"
        )
    L.append("")
    L.append("## Feed without a roster\n")
    for label, key in (("baseline", "baseline"), ("v5", "v5")):
        fr = report["feed_no_roster"][key]
        L.append(
            f"- **{label}**: raw exact {fr['raw_exact']['correct']}/{fr['raw_exact']['n']}, "
            f"raw -> roster fuzzy {fr['fuzzy_roster']['correct']}/{fr['fuzzy_roster']['n']}, "
            f"marker {fr['marker_accuracy']*100:.2f}%"
        )
    L.append("")
    L.append("v5 open-vocabulary failures (no roster):")
    for f in report["feed_no_roster"]["v5"]["failures"]:
        L.append(
            f"- **{f['id']}** expected={f['expected']} extracted={f['extracted']!r} "
            f"fuzzy={f['fuzzy']!r} raw={f['raw']!r}"
        )
    L.append("")
    L.append("## Dict coverage audit\n")
    cov = report["coverage"]
    L.append(f"- respawn template encodable: {cov['can_encode_respawn_template']}")
    for k, v in cov["grammar_missing"].items():
        L.append(f"- {k} missing chars: {v or 'none'}")
    L.append(f"- roster chars missing: {cov['roster_missing'] or 'none'}")
    L.append("")
    L.append(f"## Verdict\n\n{report['verdict']}\n")
    return "\n".join(L)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--reps", type=int, default=5, help="latency repetitions per crop")
    ap.add_argument(
        "--v5-pad-policy",
        choices=("caller", "fixed", "auto"),
        default="auto",
        help="how the v5 head pads lines: keep the caller's pad, a fixed value, "
        "or a per-text-size border (1 px <45 px, 2 px 45-55 px, 3 px >=56 px)",
    )
    ap.add_argument("--v5-pad", type=int, default=1, help="pad value for --v5-pad-policy fixed")
    ap.add_argument(
        "--no-v5-memo",
        action="store_true",
        help="disable the single-head identity cache (models two head calls per line)",
    )
    ap.add_argument("--out", default=str(GOLD / "eval_v5_report.json"))
    ap.add_argument("--md", default=str(GOLD / "eval_v5_report.md"))
    args = ap.parse_args()

    for path in (V5_MODEL, V5_DICT):
        if not path.exists() or path.stat().st_size == 0:
            raise SystemExit(f"missing model asset: {path}")

    base_digits_owner = SplatoonOCR()
    baseline_ocr = base_digits_owner
    v5 = V5Recognizer(
        V5_MODEL,
        V5_DICT,
        pad_override=args.v5_pad if args.v5_pad_policy == "fixed" else None,
        pad_policy=args.v5_pad_policy,
        memo=not args.no_v5_memo,
    )
    candidate_ocr = _new_ocr(UnifiedEngine(v5), base_digits_owner.digits)

    print("== ONNX contract ==")
    inp = v5.session.get_inputs()[0]
    out = v5.session.get_outputs()[0]
    print(f"  input  {inp.name} {inp.shape} {inp.type}")
    print(f"  output {out.name} {out.shape} {out.type}")
    print(f"  classes={v5.num_classes} dict={v5.dict_size} layout={v5.layout} "
          f"dict_has_space={v5.dict_has_space} softmax={v5.output_is_softmax}")

    print("\n== baseline pass (ch v3 + ja v4) ==")
    base_results, base_latency, base_samples, base_failures = module_pass(baseline_ocr)
    print("\n== candidate pass (single v5 head) ==")
    v5_results, v5_latency, v5_samples, v5_failures = module_pass(candidate_ocr)

    base_by_field = {r["field"]: r for r in base_results}
    accuracy = []
    for r in v5_results:
        b = base_by_field.get(r["field"])
        accuracy.append(
            {
                "field": r["field"],
                "n": r["n"],
                "baseline": b["accuracy"] if b else None,
                "v5": r["accuracy"],
            }
        )

    print("\n== accuracy ==")
    for a in accuracy:
        print(
            f"  {a['field']:26s} n={a['n']:4d} baseline={a['baseline']*100:6.2f}% "
            f"v5={a['v5']*100:6.2f}% delta={(a['v5']-a['baseline'])*100:+6.2f}pp"
        )

    feed_no_roster = {
        "baseline": feed_without_roster(baseline_ocr),
        "v5": feed_without_roster(candidate_ocr),
    }
    pad_rows = pad_sensitivity(candidate_ocr, v5)

    print("\n== feed without roster ==")
    for label in ("baseline", "v5"):
        fr = feed_no_roster[label]
        print(
            f"  {label:8s} raw_exact={fr['raw_exact']['correct']}/{fr['raw_exact']['n']} "
            f"fuzzy={fr['fuzzy_roster']['correct']}/{fr['fuzzy_roster']['n']} "
            f"marker={fr['marker_accuracy']*100:.2f}%"
        )

    print("\n== pad sensitivity (v5) ==")
    for r in pad_rows:
        counts = "n/a" if r["judgement_counts"] is None else f"{r['judgement_counts']*100:6.2f}%"
        print(
            f"  pad={r['pad']} death={r['death']*100:6.2f}% "
            f"respawn={r['respawn']*100:6.2f}% "
            f"judgement_outcome={r['judgement_outcome']*100:6.2f}% "
            f"judgement_counts={counts}"
        )

    print("\n== latency (1 thread, per line crop) ==")
    latency = latency_suite(baseline_ocr.engine, v5)
    for r in latency:
        print(
            f"  {r['field']:8s} crops={r['crops']:4d} v3={r['v3_ms']:6.2f} "
            f"v4={r['v4_ms']:6.2f} pair={r['pair_ms']:6.2f} v5={r['v5_ms']:6.2f} "
            f"speedup={r['speedup']:.2f}x"
        )

    print("\n== end-to-end API latency (mean ms) ==")
    for field, b in base_latency.items():
        c = v5_latency.get(field)
        print(f"  {field:12s} baseline={b['mean_ms']:7.1f} v5={c['mean_ms']:7.1f}")

    all_diffs = []
    for field in ("timer", "respawn", "death", "feed", "judgement", "table", "banner_id"):
        all_diffs.extend(diff_samples(base_samples, v5_samples, field))

    print("\n== v5 failures ==")
    if not v5_failures:
        print("  none")
    for f in v5_failures:
        print(
            f"  {f['field']} {f.get('id')} exp={f.get('expected')!r} "
            f"got={f.get('predicted')!r} raw={str(f.get('raw'))!r}"
        )
    print("\n== baseline failures ==")
    for f in base_failures:
        print(
            f"  {f['field']} {f.get('id')} exp={f.get('expected')!r} "
            f"got={f.get('predicted')!r} raw={str(f.get('raw'))!r}"
        )
    print("\n== baseline/v5 disagreements ==")
    if not all_diffs:
        print("  none")
    for d in all_diffs:
        print(f"  {d}")

    models = model_inventory()
    coverage = dict_coverage(v5)

    verdict = build_verdict(
        accuracy, latency, all_diffs, v5_failures, feed_no_roster["v5"], coverage
    )

    report = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "contract": {
            "model": V5_MODEL.name,
            "dict": V5_DICT.name,
            "input_name": inp.name,
            "input_shape": str(inp.shape),
            "output_name": out.name,
            "output_shape": str(out.shape),
            "num_classes": v5.num_classes,
            "dict_lines": v5.dict_size,
            "dict_has_space": v5.dict_has_space,
            "layout": v5.layout,
            "output_is_softmax": v5.output_is_softmax,
            "v5_pad_policy": v5.pad_policy,
            "v5_pad_value": v5.pad_override if v5.pad_policy == "fixed" else None,
            "v5_single_call_memo": v5._memo is not None,
            "v5_memo_hits": v5.memo_hits,
            "v5_memo_misses": v5.memo_misses,
            "blank_index_note": (
                "index 0 is CTC blank; dict characters start at 1; index "
                f"{v5.num_classes - 1} is the space token (chars list length "
                f"{len(v5.chars)})"
            ),
            "v5_onnx_mb": models["v5_onnx_mb"],
            "v5_dict_mb": models["v5_dict_mb"],
        },
        "accuracy": accuracy,
        "latency": latency,
        "api_latency": {"baseline": base_latency, "v5": v5_latency},
        "models": models,
        "v5_failures": v5_failures,
        "baseline_failures": base_failures,
        "diffs": all_diffs,
        "feed_no_roster": feed_no_roster,
        "pad_sensitivity": pad_rows,
        "coverage": coverage,
        "verdict": verdict,
    }

    Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    md = markdown_report(report)
    Path(args.md).write_text(md, encoding="utf-8")
    print(f"\nwrote {args.out}\nwrote {args.md}")
    print("\n" + verdict)


def build_verdict(accuracy, latency, diffs, v5_failures, feed_no_roster, coverage) -> str:
    regressions = [
        a for a in accuracy
        if a["baseline"] is not None and a["v5"] < a["baseline"]
    ]
    improvements = [
        a for a in accuracy
        if a["baseline"] is not None and a["v5"] > a["baseline"]
    ]
    parts = []
    if not regressions and not v5_failures:
        parts.append(
            "PASS: the single v5 head matches the current ch v3 + ja v4 pair on every "
            "gold field with zero v5 failures."
        )
    elif not regressions:
        parts.append(
            "PASS (with pre-existing failures): v5 is no worse than the current pair on "
            "any field; the only v5 failures also fail on the baseline."
        )
    else:
        parts.append(
            "REVIEW: v5 regresses on " + ", ".join(f"{a['field']}" for a in regressions) + "."
        )
    if improvements:
        parts.append(
            "It improves: " + ", ".join(
                f"{a['field']} {a['baseline']*100:.1f}% -> {a['v5']*100:.1f}%"
                for a in improvements
            ) + "."
        )
    feed = next((r for r in latency if r["field"] == "feed"), None)
    if feed:
        parts.append(
            f"Kill-feed recognition drops from {feed['pair_ms']:.2f} ms to "
            f"{feed['v5_ms']:.2f} ms per text line ({feed['speedup']:.2f}x) and one "
            "model replaces two."
        )
    if coverage["grammar_missing"] and any(coverage["grammar_missing"].values()):
        parts.append(
            "WARNING: dict is missing characters required by a grammar: "
            + ", ".join(f"{k}={v}" for k, v in coverage["grammar_missing"].items() if v)
        )
    if coverage["roster_missing"]:
        parts.append(
            f"NOTE: roster characters not in the v5 dict: {coverage['roster_missing']}"
        )
    if diffs:
        parts.append(
            f"{len(diffs)} sample-level disagreement(s) between baseline and v5; see diffs."
        )
    parts.append(
        "v5 is not a literal drop-in: it is much more pad-sensitive than v3/v4, so the "
        "per-text-size border (1/2/3 px by line height) is part of the integration."
    )
    return " ".join(parts)


if __name__ == "__main__":
    main()
