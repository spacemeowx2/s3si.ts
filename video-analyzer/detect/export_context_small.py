"""Export the multi-task MobileNetV3-Small to ONNX and evaluate it (Track 1).

The exported graph has one input (``input``, ``[B,3,288,512]``) and two outputs:

* ``logits`` ``[B,6]`` -- screen-context classes,
* ``offset`` ``[B,2]`` -- top-HUD translation ``(dx, dy)`` directly in nominal
  1920x1080 **pixels** (``tanh``-bounded to +/-80 / +/-60).

Everything is embedded in a single ``.onnx`` file (no external data).

    python export_context_small.py

Writes:

* ``models/context_mnv3s_512.onnx``
* ``models/context_small_calibration.json``  (per-class thresholds on val m1122a)
* ``models/context_small_metrics.json``       (held-out test m0304, latency, offset)

The classification protocol (dense ``eval_manifest.jsonl``, calibration on the
validation match, pooled test) matches ``evaluate_context.py`` exactly by
importing its helpers.
"""
from __future__ import annotations

import argparse
import json
import statistics
import time
from collections import defaultdict
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
import torch

from s3hud.context import CLASSES, SIGNAL_NAMES, preprocess, signals_from_class
from train_context_small import (
    OFFSET_SCALE,
    PIXEL_PER_NOMINAL,
    MultiTaskMobileNetV3Small,
)


# ------------------------------------------------------- calibration helpers
# Inlined from the retired evaluate_context.py so this export script is
# self-contained (the screen-context pipeline only keeps s3hud/context.py).
def confusion_matrix(y: list[str], p: list[str]) -> np.ndarray:
    idx = {c: i for i, c in enumerate(CLASSES)}
    m = np.zeros((len(CLASSES), len(CLASSES)), int)
    for a, b in zip(y, p):
        if b == "unknown":
            continue
        m[idx[a], idx[b]] += 1
    return m


def metrics_from_confusion(m: np.ndarray) -> dict:
    per = {}
    f1s = []
    for i, c in enumerate(CLASSES):
        tp = int(m[i, i])
        fp = int(m[:, i].sum() - tp)
        fn = int(m[i, :].sum() - tp)
        prec = tp / (tp + fp) if tp + fp else 0.0
        rec = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
        f1s.append(f1)
        per[c] = {"tp": tp, "fp": fp, "fn": fn, "precision": prec,
                  "recall": rec, "f1": f1, "support": int(m[i, :].sum())}
    return {"accuracy": float(np.trace(m) / max(1, m.sum())),
            "macro_f1": float(np.mean(f1s)),
            "macro_f1_5": float(np.mean(f1s[:5])), "per_class": per,
            "confusion": m.tolist(), "frames": int(m.sum())}


def calibrated_predict(labels: list[str], probs: np.ndarray,
                       thresholds: dict[str, float]) -> list[str]:
    out = []
    for lab, p in zip(labels, probs):
        conf = float(p[CLASSES.index(lab)])
        if lab == "other" or conf < float(thresholds.get(lab, 0.5)):
            out.append("unknown")
        else:
            out.append(lab)
    return out


def choose_threshold(y: list[str], probs: np.ndarray) -> dict:
    thresholds: dict[str, float] = {}
    negatives: dict[str, dict] = {}
    y_idx = np.array([CLASSES.index(c) for c in y])
    for i, c in enumerate(CLASSES):
        neg = probs[y_idx != i, i]
        pos = probs[y_idx == i, i]
        negatives[c] = {
            "pos_min": float(pos.min()) if len(pos) else None,
            "pos_median": float(np.median(pos)) if len(pos) else None,
            "neg_p95": float(np.percentile(neg, 95)) if len(neg) else None,
            "neg_p99": float(np.percentile(neg, 99)) if len(neg) else None,
            "neg_max": float(neg.max()) if len(neg) else None,
        }
        if c == "other":
            thresholds[c] = 0.90
        else:
            thresholds[c] = round(max(0.5, float(np.percentile(neg, 95)) + 0.10), 2)
    rows = []
    for thr in [round(0.30 + 0.05 * i, 2) for i in range(14)]:
        pred = calibrated_predict([CLASSES[int(p.argmax())] for p in probs], probs,
                                  {c: thr for c in CLASSES})
        known = [(a, b) for a, b in zip(y, pred) if b != "unknown"]
        correct = sum(a == b for a, b in known)
        acc = correct / len(known) if known else 0.0
        rows.append({"threshold": thr, "coverage": len(known) / len(y),
                     "known_accuracy": acc, "unknown_rate": 1 - len(known) / len(y),
                     "confident_errors": len(known) - correct})
    return {"thresholds": thresholds, "negative_stats": negatives, "sweep": rows}


def signal_metrics(y: list[str], pred: list[str]) -> dict:
    out = {}
    for sig in SIGNAL_NAMES:
        tp = fp = fn = tn = abst = 0
        for gt, pr in zip(y, pred):
            truth = (gt == "hud" or gt == "finish_banner") if sig == "hud" else gt == sig
            if pr == "unknown":
                abst += 1
                if truth:
                    fn += 1
                else:
                    tn += 1
                continue
            got = signals_from_class(pr)[sig]
            if truth and got:
                tp += 1
            elif truth and not got:
                fn += 1
            elif not truth and got:
                fp += 1
            else:
                tn += 1
        prec = tp / (tp + fp) if tp + fp else 0.0
        rec = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
        out[sig] = {"tp": tp, "fp": fp, "fn": fn, "tn": tn, "abstain": abst,
                    "precision": prec, "recall": rec, "f1": f1}
    return out

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data_context"
MODELS = ROOT / "models"
REPO = ROOT.parent.parent
SIZE = (512, 288)
OFFSET_MODEL = MODELS / "hud11n_960.onnx"

REAL_RECORDINGS = {
    "m0536": ("recordings/2026-11-27 05-36-09.mkv", 4),
    "m0643": ("recordings/2026-11-26 06-43-18.mkv", -5),
    "m0810": ("recordings/2026-11-26 08-10-18.mkv", 0),
    "m1129": ("recordings/2026-11-29 07-04-37.mkv", 0),
}


# ------------------------------------------------------------------ utilities
def load_manifest(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()
            if line.strip()]


def repo_rel(path: Path) -> str:
    """Path relative to the repo root, tolerant of relative inputs."""
    try:
        return str(path.resolve().relative_to(REPO)).replace("\\", "/")
    except ValueError:
        return str(path)


def load_offsets(path: Path) -> dict[str, dict]:
    return json.loads(path.read_text(encoding="utf-8")).get("frames", {})


def read_image(row: dict) -> np.ndarray | None:
    return cv2.imread(str(DATA / row["path"]))


def softmax(logits: np.ndarray) -> np.ndarray:
    z = logits - logits.max()
    p = np.exp(z)
    return p / p.sum()


def make_session(path: Path, threads: int = 1) -> ort.InferenceSession:
    so = ort.SessionOptions()
    so.intra_op_num_threads = threads
    so.inter_op_num_threads = threads
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])


# --------------------------------------------------------------- classification
def run_classifier(session: ort.InferenceSession, rows: list[dict],
                   want_probs: bool = True) -> tuple[list[str], np.ndarray]:
    name = session.get_inputs()[0].name
    labels, probs = [], []
    for row in rows:
        img = read_image(row)
        if img is None:
            probs.append(np.full(len(CLASSES), 1.0 / len(CLASSES)))
            labels.append("other")
            continue
        logits = session.run(None, {name: preprocess(img)})[0][0]
        p = softmax(np.asarray(logits, np.float64))
        probs.append(p)
        labels.append(CLASSES[int(p.argmax())])
    return labels, np.asarray(probs)


def evaluate_classifier(onnx_path: Path, eval_rows: list[dict],
                        val_match: str, test_match: str) -> dict:
    sess = make_session(onnx_path)
    by = defaultdict(list)
    for row in eval_rows:
        by[row["match"]].append(row)
    for rows in by.values():
        rows.sort(key=lambda r: r["t"])
    raw = {}
    for match, rows in by.items():
        raw[match] = (rows, *run_classifier(sess, rows))

    val_rows = raw[val_match][0]
    val_labels = [r["cls"] for r in val_rows]
    val_probs = raw[val_match][2]
    calib = choose_threshold(val_labels, val_probs)
    thresholds = calib["thresholds"]

    def score(rows, labels, probs):
        pred = calibrated_predict(labels, probs, thresholds)
        y = [r["cls"] for r in rows]
        m = confusion_matrix(y, pred)
        met = metrics_from_confusion(m)
        met["signals"] = signal_metrics(y, pred)
        met["unknown_rate"] = sum(1 for p in pred if p == "unknown") / max(1, len(pred))
        met["coverage"] = 1.0 - met["unknown_rate"]
        return met

    result = {"thresholds": thresholds, "calibration": calib,
              "val_match": val_match, "test_match": test_match}
    for split, match in (("val", val_match), ("test", test_match)):
        rows, labels, probs = raw[match]
        result[split] = score(rows, labels, probs)
        result[split]["match"] = match
        result[split]["per_class_f1"] = {
            c: result[split]["per_class"][c]["f1"] for c in CLASSES}
    # Pooled test == the single held-out match, but keep the same shape as
    # evaluate_context.py for an easy A/B diff.
    result["pooled_test"] = result["test"]
    result["pooled_val"] = result["val"]
    return result


# --------------------------------------------------------------------- offset
def predict_offset(session: ort.InferenceSession, img: np.ndarray) -> np.ndarray:
    name = session.get_inputs()[0].name
    outs = session.run(None, {name: preprocess(img)})
    if len(outs) < 2:
        raise RuntimeError("model did not export an 'offset' output")
    return np.asarray(outs[1][0], np.float64)


def offset_metrics(errors: np.ndarray, gts: np.ndarray | None = None) -> dict:
    """Error stats; ``zero_baseline_px`` is mean |gt|, i.e. predicting (0, 0)."""
    if len(errors) == 0:
        return {"frames": 0}
    errors = np.abs(errors)
    out = {
        "frames": int(len(errors)),
        "mae_px": float(errors.mean()),
        "mae_x_px": float(errors[:, 0].mean()),
        "mae_y_px": float(errors[:, 1].mean()),
        "median_px": float(np.median(errors)),
        "p90_px": float(np.percentile(errors, 90)),
        "p95_px": float(np.percentile(errors, 95)),
        "within_2px": float((errors.max(1) <= 2).mean()),
        "within_4px": float((errors.max(1) <= 4).mean()),
    }
    if gts is not None:
        out["zero_baseline_px"] = float(np.abs(np.asarray(gts, np.float64)).mean())
    return out


def eval_offset_frames(session, rows, teachers) -> tuple[np.ndarray, list[dict]]:
    errors, detail = [], []
    for row in rows:
        teacher = teachers.get(row["id"])
        if teacher is None:
            continue
        img = read_image(row)
        if img is None:
            continue
        pred = predict_offset(session, img)
        gt = np.array([teacher["dx"], teacher["dy"]], np.float64)
        errors.append(pred - gt)
        detail.append({"id": row["id"], "match": row.get("match"),
                       "pred": pred.round(2).tolist(), "gt": gt.tolist()})
    return np.asarray(errors), detail


def eval_offset_synthetic(session, rows, teachers, rng) -> tuple[np.ndarray, list]:
    errors, detail = [], []
    for row in rows:
        teacher = teachers.get(row["id"])
        if teacher is None:
            continue
        img = read_image(row)
        if img is None:
            continue
        for _ in range(3):
            tx = float(rng.integers(-20, 21))
            ty = float(rng.integers(-20, 21))
            M = np.float32([[1.0, 0.0, tx * PIXEL_PER_NOMINAL],
                            [0.0, 1.0, ty * PIXEL_PER_NOMINAL]])
            shifted = cv2.warpAffine(img, M, (SIZE[0], SIZE[1]),
                                     flags=cv2.INTER_LINEAR,
                                     borderMode=cv2.BORDER_CONSTANT,
                                     borderValue=(114, 114, 114))
            pred = predict_offset(session, shifted)
            gt = np.array([teacher["dx"] + tx, teacher["dy"] + ty], np.float64)
            errors.append(pred - gt)
            detail.append({"id": row["id"], "shift": [tx, ty],
                           "pred": pred.round(2).tolist(), "gt": gt.tolist()})
    return np.asarray(errors), detail


def find_hud_frames(session, detector, recording: Path, want: int = 5,
                    candidates: int = 100, start_frac: float = 0.02,
                    end_frac: float = 0.98) -> list[dict]:
    cap = cv2.VideoCapture(str(recording))
    if not cap.isOpened():
        return []
    fps = cap.get(cv2.CAP_PROP_FPS) or 60.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    found = []
    name = session.get_inputs()[0].name
    for k in range(candidates):
        t = (start_frac + (end_frac - start_frac) * k / max(1, candidates - 1)) * total / fps
        cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000.0)
        ok, frame = cap.read()
        if not ok or frame is None:
            continue
        small = cv2.resize(frame, SIZE, interpolation=cv2.INTER_AREA)
        logits = session.run(None, {name: preprocess(small)})[0][0]
        if CLASSES[int(np.argmax(logits))] != "hud":
            continue
        est = estimate_offset(detector.detect(frame), frame.shape[1], frame.shape[0])
        if est is None:
            continue
        pred = predict_offset(session, small)
        found.append({"t": round(float(t), 2), "frame": frame,
                      "teacher": est, "pred": pred,
                      "recording": str(recording.relative_to(REPO)
                                       ).replace("\\", "/")})
        if len(found) >= want:
            break
    cap.release()
    return found


def eval_real_recordings(session, max_frames: int = 5) -> dict:
    try:
        from s3hud.inference import HudDetector
        from label_hud_offsets import estimate_offset
    except Exception as exc:  # optional legacy teacher stack
        return {"skipped": f"legacy teacher unavailable: {exc}"}
    if not OFFSET_MODEL.exists():
        return {"skipped": f"missing teacher model {OFFSET_MODEL.name}"}
    detector = HudDetector(OFFSET_MODEL, conf=0.25)
    out = {}
    for match, (rel, expected_dx) in REAL_RECORDINGS.items():
        path = REPO / rel
        if not path.exists():
            out[match] = {"error": f"missing {rel}"}
            continue
        frames = find_hud_frames(session, detector, path, want=max_frames)
        if not frames:
            out[match] = {"error": "no HUD frame with >=6 teacher icons"}
            continue
        errors = []
        rows = []
        for f in frames:
            gt = np.array([f["teacher"]["dx"], f["teacher"]["dy"]], np.float64)
            errors.append(f["pred"] - gt)
            rows.append({
                "t": f["t"],
                "pred": f["pred"].round(2).tolist(),
                "teacher": [int(gt[0]), int(gt[1])],
                "matched": f["teacher"]["matched"],
                "confidence": f["teacher"]["confidence"],
            })
        errors = np.asarray(errors)
        out[match] = {
            "recording": rel,
            "expected_teacher": [int(expected_dx), 0],
            "detail": rows,
            **offset_metrics(errors, np.array([r["teacher"] for r in rows])),
        }
        print(f"  {match}: {len(rows)} frames, MAE {out[match]['mae_px']:.2f} px")
    return out


# ------------------------------------------------------------------- latency
def measure_latency(onnx_path: Path, frame: np.ndarray, iters: int = 100) -> dict:
    sess = make_session(onnx_path, threads=1)
    name = sess.get_inputs()[0].name
    blob = preprocess(frame)
    for _ in range(5):
        sess.run(None, {name: blob})
    inf = []
    e2e = []
    for _ in range(iters):
        t0 = time.perf_counter()
        sess.run(None, {name: blob})
        inf.append((time.perf_counter() - t0) * 1000.0)
        t0 = time.perf_counter()
        xx = preprocess(frame)
        sess.run(None, {name: xx})
        e2e.append((time.perf_counter() - t0) * 1000.0)

    def stats(times):
        times = sorted(times)
        return {"p50_ms": round(statistics.median(times), 2),
                "p95_ms": round(times[int(0.95 * (len(times) - 1))], 2),
                "mean_ms": round(statistics.mean(times), 2),
                "iters": len(times)}

    return {"inference_only": stats(inf), "preprocess_and_inference": stats(e2e),
            "intra_op_num_threads": 1, "input": list(SIZE)}


# ---------------------------------------------------------------------- main
def export_onnx(ckpt: Path, out: Path) -> tuple[torch.nn.Module, float, float]:
    state = torch.load(ckpt, map_location="cpu", weights_only=False)
    arch = state.get("arch", {})
    model = MultiTaskMobileNetV3Small(pretrained=False,
                                      offset_tap=arch.get("offset_tap", "32"))
    model.load_state_dict(state["model"])
    model.eval()
    print(f"  arch {model.arch()}")
    dummy = torch.zeros(1, 3, SIZE[1], SIZE[0])
    torch.onnx.export(
        model, dummy, str(out),
        input_names=["input"], output_names=["logits", "offset"],
        opset_version=17, do_constant_folding=True, dynamo=False,
        dynamic_axes={"input": {0: "batch"}, "logits": {0: "batch"},
                      "offset": {0: "batch"}},
    )
    with torch.no_grad():
        t_logits, t_offset = model(dummy)
    sess = make_session(out)
    names = {o.name: i for i, o in enumerate(sess.get_outputs())}
    outs = sess.run(None, {sess.get_inputs()[0].name: dummy.numpy()})
    d_logits = float(np.max(np.abs(t_logits.numpy() - outs[names["logits"]])))
    d_offset = float(np.max(np.abs(t_offset.numpy() - outs[names["offset"]])))
    # A single embedded file means no .onnx.data sidecar.
    sidecar = out.with_suffix(".onnx.data")
    if sidecar.exists():
        raise SystemExit(f"unexpected external data file {sidecar}")
    return model, d_offset, d_logits


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=Path, default=MODELS / "context_mnv3s_512.pt")
    ap.add_argument("--out", type=Path, default=MODELS / "context_mnv3s_512.onnx")
    ap.add_argument("--offsets", type=Path, default=DATA / "hud_offsets.json")
    ap.add_argument("--baseline", type=Path,
                    default=MODELS / "context_mnv3l_512.onnx")
    ap.add_argument("--latency-iters", type=int, default=100)
    ap.add_argument("--real-frames", type=int, default=5)
    ap.add_argument("--skip-baseline", action="store_true")
    args = ap.parse_args()

    if not args.ckpt.exists():
        raise SystemExit(f"missing checkpoint {args.ckpt}")
    teachers = load_offsets(args.offsets)
    out_size_mb = 0.0

    print(f"exporting {args.ckpt.name} -> {args.out.name}")
    _, d_offset, d_logits = export_onnx(args.ckpt, args.out)
    out_size_mb = args.out.stat().st_size / 1e6
    print(f"  size {out_size_mb:.2f} MB  parity logits {d_logits:.2e} "
          f"offset {d_offset:.2e}")
    if not (d_logits < 1e-4 and d_offset < 1e-4):
        raise SystemExit(f"ONNX parity exceeds 1e-4: logits {d_logits:.2e} "
                         f"offset {d_offset:.2e}")

    sess = make_session(args.out)
    print("outputs:", [(o.name, o.shape, o.type) for o in sess.get_outputs()])

    # ---- classification (dense eval protocol) -----------------------------
    eval_rows = load_manifest(DATA / "eval_manifest.jsonl")
    print("classifying dense eval set ...")
    small = evaluate_classifier(args.out, eval_rows, "m1122a", "m0304")
    has_base = (not args.skip_baseline) and args.baseline.exists()
    if has_base:
        print("calibrating baseline ...")
        base = evaluate_classifier(args.baseline, eval_rows, "m1122a", "m0304")
    else:
        print(f"baseline model {args.baseline} unavailable; skipping baseline")
        base = None

    calib_payload = {
        "model": repo_rel(args.out),
        "validation_match": "m1122a",
        "method": ("validation match only; per-class max(0.5, p95 of "
                   "negative-class probability + 0.10); other is never emitted"),
        "thresholds": small["thresholds"], **small["calibration"],
    }
    (MODELS / "context_small_calibration.json").write_text(
        json.dumps(calib_payload, indent=2), encoding="utf-8")

    # ---- offset ------------------------------------------------------------
    manifest = load_manifest(DATA / "manifest.jsonl")
    hud_val = [r for r in manifest if r["split"] == "val" and r["cls"] == "hud"]
    hud_test = [r for r in manifest if r["split"] == "test" and r["cls"] == "hud"]
    err_val, det_val = eval_offset_frames(sess, hud_val, teachers)
    err_test, det_test = eval_offset_frames(sess, hud_test, teachers)
    print("  offset val/test done")

    rng = np.random.default_rng(2026)
    synth_rows = hud_val + hud_test
    err_syn, det_syn = eval_offset_synthetic(sess, synth_rows, teachers, rng)
    print("  offset synthetic done")

    print("real recordings ...")
    real = eval_real_recordings(sess, max_frames=args.real_frames)

    # ---- latency -----------------------------------------------------------
    rng2 = np.random.default_rng(3)
    frame = rng2.integers(0, 255, (720, 1280, 3), dtype=np.uint8)
    print("latency (single thread) ...")
    lat_small = measure_latency(args.out, frame, args.latency_iters)
    lat_base = (measure_latency(args.baseline, frame, args.latency_iters)
                if has_base else None)
    e2e = lat_small["preprocess_and_inference"]
    if not (e2e["p50_ms"] < 9.5 and e2e["p95_ms"] < 11.0):
        raise SystemExit(f"single-thread CPU e2e latency exceeds budget: {e2e}")
    base_size_mb = args.baseline.stat().st_size / 1e6 if has_base else None

    pooled = small["pooled_test"]
    base_pooled = base["pooled_test"] if base else None
    result = {
        "model": repo_rel(args.out),
        "checkpoint": repo_rel(args.ckpt),
        "size_mb": round(out_size_mb, 2),
        "baseline": ({
            "model": repo_rel(args.baseline),
            "size_mb": round(base_size_mb, 2),
        } if has_base else None),
        "inputs": [{"name": i.name, "shape": i.shape, "type": i.type}
                   for i in sess.get_inputs()],
        "outputs": [{"name": o.name, "shape": o.shape, "type": o.type}
                    for o in sess.get_outputs()],
        "parity": {"logits_max_abs": d_logits, "offset_max_abs_px": d_offset},
        "classification": {"small": small, "baseline": base},
        "offset": {
            "val_hud_frames": offset_metrics(
                err_val, np.array([d["gt"] for d in det_val])),
            "test_hud_frames": offset_metrics(
                err_test, np.array([d["gt"] for d in det_test])),
            "synthetic_shift_-20_20": offset_metrics(
                err_syn, np.array([d["gt"] for d in det_syn])),
            "real_recordings": real,
        },
        "latency": {"small": lat_small, "baseline": lat_base},
        "ab_delta_test": ({
            "accuracy": pooled["accuracy"] - base_pooled["accuracy"],
            "macro_f1_5": pooled["macro_f1_5"] - base_pooled["macro_f1_5"],
            "unknown_rate": pooled["unknown_rate"] - base_pooled["unknown_rate"],
        } if base_pooled else None),
    }
    (MODELS / "context_small_metrics.json").write_text(
        json.dumps(result, indent=2), encoding="utf-8")

    summary = {
        "size_mb": result["size_mb"],
        "baseline_size_mb": base_size_mb,
        "latency_small_inference": lat_small["inference_only"],
        "latency_base_inference": lat_base["inference_only"] if lat_base else None,
        "latency_small_e2e": e2e,
        "latency_base_e2e": lat_base["preprocess_and_inference"] if lat_base else None,
        "test": {k: pooled[k] for k in
                 ("frames", "accuracy", "macro_f1", "macro_f1_5", "unknown_rate")},
        "baseline_test": ({k: base_pooled[k] for k in
                           ("frames", "accuracy", "macro_f1", "macro_f1_5",
                            "unknown_rate")} if base_pooled else None),
        "per_class_f1": pooled["per_class_f1"],
        "offset": result["offset"],
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
