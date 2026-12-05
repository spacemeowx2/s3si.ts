"""Verify the top-HUD icon model through the exact live roster ledger.

This replays real recordings, runs the same 70x50 / 34x30 windows and the same
Bayesian `RosterLedger` (hazards, bounded log-likelihood, `deadFirstAt`, episode
counting) as `live_next/roster.ts`, and reports team kills/deaths.

What makes the replay faithful:

- ffmpeg builds the *live camera composite* layout (512x288 context beside the
  560x60 top HUD, BGR), exactly like `live_next/camera.ts`; the top crop is
  converted back to RGB before the icon models.
- The top HUD is read only on frames the context model calls `hud` (the live
  `TeamLedger.observe` gate), not on map/death/menu frames.
- Teacher mode is the product pair: `icon3.onnx` softmax, then the same
  `applyTightVeto` against `icon.onnx`'s `sigmoid(logit)` on the central
  34x30 slice (`y 10..40`, `x 18..52` of the 50x70 window).
- Student mode is one model, one call: `icon3_v2.onnx` softmax.

It also fits the ledger `slope` on the held-out `03-04` video by maximum
likelihood of `log(p_dead/p_alive)`, so a student whose logits are sharper or
flatter than `icon3.onnx` can be checked with an honest calibration.

Usage:
  python verify_icon3_ledger.py                       # teacher + student, both videos
  python verify_icon3_ledger.py --student ../models_b4/icon3_v2.onnx
  python verify_icon3_ledger.py --mode teacher --videos m0810
  python verify_icon3_ledger.py --slope fitted --emit
  python verify_icon3_ledger.py --refit-out ../models_b4/realtime_v2.json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
from dataclasses import dataclass, field

import numpy as np
import onnxruntime as ort

from paths import DATA_DIR, MODELS_DIR, VIDEO_DIR

W = 560
FRAME_W = 620
CTX_W, CTX_H = 512, 288
TOP_H = 60
CENTRES = [90, 137, 177, 219, 342, 386, 432, 472]
BOX_X, BOX_W, BOX_H, Y0 = 35, 70, 50, 5
TIGHT_X, TIGHT_W, TIGHT_H, TIGHT_Y0 = 17, 34, 30, 15
TIGHT_VETO = 0.5
EPS = 1e-9
MAX_LOG_ODDS = 30.0
VAL_VIDEO = "2026-11-26 03-04-28.mkv"

MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
CTX_CLASSES = ["hud", "map_open", "finish_banner", "result_screen", "menu", "other"]

MATCHES = {
    "m0810": {
        "video": "2026-11-26 08-10-18.mkv",
        "start": 61.9,
        "end": 381.9,
        "truth": (28, 22),
        "note": "held-out HMM, exact product pairwise result 28/22",
    },
    "m0643": {
        "video": "2026-11-26 06-43-18.mkv",
        "start": 240.2,
        "end": 541.0,
        "truth": (27, 35),
        "note": "shifted/multi-session, truth 27/35",
    },
}


def clamp(x: float, lo: float, hi: float) -> float:
    return lo if x < lo else hi if x > hi else x


def sigmoid(x: float) -> float:
    if x >= 0:
        return 1.0 / (1.0 + math.exp(-x))
    e = math.exp(x)
    return e / (1.0 + e)


def logit(p: float) -> float:
    return math.log(p / (1.0 - p))


def softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - logits.max(axis=-1, keepdims=True)
    exp = np.exp(shifted)
    return exp / exp.sum(axis=-1, keepdims=True)


def cpu_options(intra: int = 1) -> ort.SessionOptions:
    options = ort.SessionOptions()
    options.intra_op_num_threads = intra
    options.inter_op_num_threads = 1
    return options


def frame_chunks(video: str, start: float, end: float, chunk: int = 32):
    """Yield (chunk, BGR composite) chunks of the live camera layout."""
    graph = (
        "fps=10,scale=1920:1080,split=2[ctx][to];"
        f"[ctx]scale={CTX_W}:{CTX_H}:flags=area,pad={FRAME_W}:{CTX_H}:0:0:black[c];"
        f"[to]crop=1120:120:400:0,scale={W}:{TOP_H},pad={FRAME_W}:{TOP_H}:0:0:black[t];"
        "[c][t]vstack=inputs=2,format=bgr24[out]"
    )
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-ss", f"{start:.3f}", "-t", f"{max(0.0, end - start):.3f}",
        "-i", str(VIDEO_DIR / video),
        "-filter_complex", graph, "-map", "[out]",
        "-f", "rawvideo", "-pix_fmt", "bgr24", "-",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    frame_bytes = FRAME_W * (CTX_H + TOP_H) * 3
    pending: list[np.ndarray] = []
    try:
        while True:
            buf = proc.stdout.read(frame_bytes)
            if len(buf) < frame_bytes:
                break
            pending.append(
                np.frombuffer(buf, np.uint8).reshape(CTX_H + TOP_H, FRAME_W, 3)
            )
            if len(pending) == chunk:
                yield np.stack(pending)
                pending = []
        if pending:
            yield np.stack(pending)
    finally:
        proc.stdout.close()
        proc.wait()


def context_hud(probs: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Returns (hud mask, class ids) with the live context.ts threshold rules."""
    cls = probs.argmax(axis=1)
    conf = probs.max(axis=1)
    # context.ts sets signals.hud for `hud` and `finish_banner`; a confident
    # other is `unknown` and contributes nothing.
    hud = ((cls == 0) | (cls == 2)) & (conf >= 0.5) & (cls != 5)
    return hud, cls


def build_windows(composite: np.ndarray, dx: int, dy: int, top_only_rgb: bool = True):
    """Build the live 70x50 windows and the central 34x30 crops for one chunk."""
    tops = composite[:, CTX_H:CTX_H + TOP_H, :W, :]
    if top_only_rgb:
        tops = tops[:, :, :, ::-1]  # BGR -> RGB
    b = len(tops)
    dx = round(dx / 2)
    dy = round(dy / 2)
    xs = [int(clamp(c - BOX_X + dx, 0, W - BOX_W)) for c in CENTRES]
    txs = [int(clamp(c - TIGHT_X + dx, 0, W - TIGHT_W)) for c in CENTRES]
    y0 = int(clamp(Y0 + dy, 0, TOP_H - BOX_H))
    ty0 = int(clamp(TIGHT_Y0 + dy, 0, TOP_H - TIGHT_H))
    full = np.empty((b, 8, 3, BOX_H, BOX_W), np.float32)
    tight = np.empty((b, 8, 3, TIGHT_H, TIGHT_W), np.float32)
    for i in range(b):
        for s in range(8):
            win = tops[i, y0:y0 + BOX_H, xs[s]:xs[s] + BOX_W]
            full[i, s] = win.astype(np.float32).transpose(2, 0, 1) / 255.0
            crop = tops[i, ty0:ty0 + TIGHT_H, txs[s]:txs[s] + TIGHT_W]
            tight[i, s] = crop.astype(np.float32).transpose(2, 0, 1) / 255.0
    return full.reshape(-1, 3, BOX_H, BOX_W), tight.reshape(-1, 3, TIGHT_H, TIGHT_W)


@dataclass
class Slot:
    state: str = "alive"
    log_odds: float = -MAX_LOG_ODDS
    last_seen_at: float = -math.inf
    dead_first_at: float | None = None
    seen_alive_since_death: bool = True
    last_death_at: float = -math.inf


@dataclass
class Calibration:
    slope: float = 0.46
    hazard_alive_per_s: float = 0.0132
    hazard_dead_per_s: float = 0.1514
    lr_min: float = -4.0155
    lr_max: float = 6.6357


@dataclass
class Ledger:
    calibration: Calibration
    slots: list[Slot] = field(default_factory=lambda: [Slot() for _ in range(8)])
    team_deaths: int = 0
    team_kills: int = 0
    personal_deaths: int = 0
    events: list[tuple[float, int, str]] = field(default_factory=list)

    def reset(self) -> None:
        self.slots = [Slot() for _ in range(8)]
        self.team_deaths = 0
        self.team_kills = 0
        self.personal_deaths = 0
        self.events = []

    def _advance(self, st: Slot, t: float) -> None:
        if not math.isfinite(st.last_seen_at):
            st.last_seen_at = t
            return
        dt = t - st.last_seen_at
        if dt <= 0:
            return
        p = sigmoid(st.log_odds)
        stay_dead = math.exp(-self.calibration.hazard_dead_per_s * dt)
        become_dead = 1.0 - math.exp(-self.calibration.hazard_alive_per_s * dt)
        dead = p * stay_dead + (1.0 - p) * become_dead
        st.log_odds = clamp(logit(clamp(dead, EPS, 1.0 - EPS)), -MAX_LOG_ODDS, MAX_LOG_ODDS)
        st.last_seen_at = t

    def _settle(self, st: Slot, slot: int, t: float) -> None:
        dead = st.log_odds >= 0.0
        if dead == (st.state == "dead"):
            return
        if dead:
            at = st.dead_first_at if st.dead_first_at is not None else t
            st.state = "dead"
            st.dead_first_at = None
            if st.seen_alive_since_death:
                st.seen_alive_since_death = False
                st.last_death_at = at
                if slot < 4:
                    self.team_deaths += 1
                else:
                    self.team_kills += 1
                if slot == 0:
                    self.personal_deaths += 1
                self.events.append((at, slot, "enemy" if slot >= 4 else "ally"))
        else:
            st.state = "alive"
            st.seen_alive_since_death = True
            st.dead_first_at = None

    def observe(self, t: float, reads: list[tuple[float, float, float] | None]) -> None:
        for slot, read in enumerate(reads):
            if read is None:
                continue
            alive, dead, covered = read
            if covered >= alive and covered >= dead:
                continue
            st = self.slots[slot]
            self._advance(st, t)
            ratio = self.calibration.slope * math.log((dead + EPS) / (alive + EPS))
            ratio = clamp(ratio, self.calibration.lr_min, self.calibration.lr_max)
            st.log_odds = clamp(st.log_odds + ratio, -MAX_LOG_ODDS, MAX_LOG_ODDS)
            if st.state == "alive":
                if dead > alive:
                    if st.dead_first_at is None:
                        st.dead_first_at = t
                else:
                    st.dead_first_at = None
            self._settle(st, slot, t)


class Reader:
    def __init__(self, mode: str, student: str | None, models: str):
        self.mode = mode
        self.icon3 = ort.InferenceSession(
            os.path.join(models, "icon3.onnx"), cpu_options(), providers=["CPUExecutionProvider"]
        )
        self.icon = ort.InferenceSession(
            os.path.join(models, "icon.onnx"), cpu_options(), providers=["CPUExecutionProvider"]
        )
        self.student = (
            ort.InferenceSession(student, cpu_options(), providers=["CPUExecutionProvider"])
            if mode in ("student", "both") and student
            else None
        )

    def read(self, full: np.ndarray, tight: np.ndarray):
        out: dict[str, np.ndarray] = {}
        if self.mode in ("teacher", "both"):
            p3 = softmax(self.icon3.run(None, {"input": full})[0].astype(np.float64))
            td = 1.0 / (1.0 + np.exp(-self.icon.run(None, {"input": tight})[0][:, 0]))
            alive, dead, covered = p3[:, 0], p3[:, 1], p3[:, 2]
            is_cov = (covered >= alive) & (covered >= dead)
            veto = (alive > dead) & ~is_cov & (td >= TIGHT_VETO)
            p3[veto] = (0.0, 0.0, 1.0)
            out["teacher"] = p3
        if self.student is not None:
            out["student"] = softmax(
                self.student.run(None, {"input": full})[0].astype(np.float64)
            )
        return out


def run_video(
    match: dict,
    reader: Reader,
    labels: list[str],
    slope: dict[str, float],
    gate: bool,
    emit: bool,
    dx: int,
    dy: int,
    ctx_session: ort.InferenceSession,
):
    ledgers = {name: Ledger(Calibration(slope=slope[name])) for name in labels}
    frames = 0
    hud_frames = 0
    for comp in frame_chunks(match["video"], match["start"], match["end"]):
        b = len(comp)
        ctx_in = comp[:, :CTX_H, :CTX_W, :][:, :, :, ::-1].astype(np.float32) / 255.0
        ctx_in = (ctx_in - MEAN[None, None, None, :]) / STD[None, None, None, :]
        ctx_in = np.ascontiguousarray(ctx_in.transpose(0, 3, 1, 2))
        ctx_probs = softmax(
            ctx_session.run(None, {"input": ctx_in})[0].astype(np.float64)
        )
        hud, _ = context_hud(ctx_probs)
        if not gate:
            hud[:] = True
        idx = np.where(hud)[0]
        if len(idx) == 0:
            frames += b
            continue
        full, tight = build_windows(comp[idx], dx, dy)
        reads = reader.read(full, tight)
        for name in labels:
            p = reads[name]
            for local, frame_i in enumerate(idx):
                t = match["start"] + (frames + int(frame_i)) / 10.0
                row = p[local * 8:(local + 1) * 8]
                ledgers[name].observe(
                    t, [tuple(map(float, r)) for r in row]
                )
        frames += b
        hud_frames += len(idx)
    return ledgers, frames, hud_frames


def fit_slope(model: str, models: str) -> tuple[float, float]:
    """MLE slope of log(P(dead)/P(alive)) on the held-out 03-04 windows."""
    raw = np.memmap(os.path.join(DATA_DIR, "icon-ctx3", "ctx.u8"), dtype=np.uint8, mode="r")
    ctx = raw.reshape(-1, 50, 70, 3)
    labels = np.load(os.path.join(DATA_DIR, "icon-ctx3", "labels.npy"))
    meta = [
        json.loads(l)
        for l in open(os.path.join(DATA_DIR, "icon-ctx3", "meta.jsonl"), encoding="utf-8")
    ]
    videos = np.array([m["video"] for m in meta])
    idx = np.where((labels >= 0) & (videos == VAL_VIDEO))[0]
    session = ort.InferenceSession(model, cpu_options(), providers=["CPUExecutionProvider"])
    xs: list[np.ndarray] = []
    ys: list[np.ndarray] = []
    for i in range(0, len(idx), 256):
        ii = idx[i:i + 256]
        x = ctx[ii].astype(np.float32) / 255.0
        p = softmax(session.run(None, {"input": np.ascontiguousarray(x.transpose(0, 3, 1, 2))})[0])
        keep = labels[ii] < 2
        xlog = np.log((p[keep, 1] + EPS) / (p[keep, 0] + EPS))
        xs.append(xlog)
        ys.append((labels[ii][keep] == 1).astype(np.float64))
    x = np.concatenate(xs)
    y = np.concatenate(ys)
    a = 0.46
    for _ in range(50):
        p = 1.0 / (1.0 + np.exp(-a * x))
        grad = float(((y - p) * x).sum())
        hess = float((p * (1.0 - p) * x * x).sum())
        if hess <= 1e-12:
            break
        step = grad / hess
        a += step
        if abs(step) < 1e-7:
            break
    a = float(a)
    # fraction of val alive frames that would be pulled over by one frame at
    # the ledger bounds, a quick sanity print for the report
    return a, float(y.mean())


def val_confusion(model: str, models: str) -> dict:
    raw = np.memmap(os.path.join(DATA_DIR, "icon-ctx3", "ctx.u8"), dtype=np.uint8, mode="r")
    ctx = raw.reshape(-1, 50, 70, 3)
    labels = np.load(os.path.join(DATA_DIR, "icon-ctx3", "labels.npy"))
    meta = [
        json.loads(l)
        for l in open(os.path.join(DATA_DIR, "icon-ctx3", "meta.jsonl"), encoding="utf-8")
    ]
    videos = np.array([m["video"] for m in meta])
    idx = np.where((labels >= 0) & (videos == VAL_VIDEO))[0]
    session = ort.InferenceSession(model, cpu_options(), providers=["CPUExecutionProvider"])
    pred = []
    for i in range(0, len(idx), 256):
        ii = idx[i:i + 256]
        x = ctx[ii].astype(np.float32) / 255.0
        out = session.run(None, {"input": np.ascontiguousarray(x.transpose(0, 3, 1, 2))})[0]
        pred.append(out.argmax(1))
    pred = np.concatenate(pred)
    conf = np.zeros((3, 3), int)
    for a, b in zip(labels[idx], pred):
        conf[a, b] += 1
    rows = conf.sum(axis=1)
    return {
        "confusion": conf.tolist(),
        "alive_to_dead": int(conf[0, 1]),
        "alive_n": int(rows[0]),
        "alive_to_dead_rate": float(conf[0, 1] / rows[0]) if rows[0] else 0.0,
        "dead_to_alive": int(conf[1, 0]),
        "dead_n": int(rows[1]),
        "dead_to_alive_rate": float(conf[1, 0] / rows[1]) if rows[1] else 0.0,
    }


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--student", default=str(MODELS_DIR / "icon3_v2.onnx"))
    ap.add_argument("--models", default=str(MODELS_DIR))
    ap.add_argument("--mode", choices=["teacher", "student", "both"], default="both")
    ap.add_argument("--videos", default="m0810,m0643")
    ap.add_argument(
        "--slope", choices=["default", "fitted"], default="default",
        help="default = realtime.json 0.46; fitted = MLE on held-out 03-04",
    )
    ap.add_argument("--no-gate", action="store_true", help="read every frame")
    ap.add_argument("--emit", action="store_true", help="print every roster event")
    ap.add_argument("--dx", type=int, default=0)
    ap.add_argument("--dy", type=int, default=0)
    ap.add_argument("--out", default="")
    ap.add_argument(
        "--refit-out", default="",
        help="write a realtime_v2.json with the fitted slope (never realtime.json)",
    )
    return ap.parse_args()


def main() -> None:
    args = parse_args()
    labels = ["teacher"] if args.mode == "teacher" else ["student"] if args.mode == "student" else ["teacher", "student"]
    realtime = json.load(open(os.path.join(args.models, "realtime.json"), encoding="utf-8"))
    icon = realtime["icon"]
    slope = {
        "teacher": float(icon["slope"]),
        "student": float(icon["slope"]),
    }
    fitted = None
    if args.slope == "fitted":
        for name in labels:
            if name == "teacher":
                slope[name] = float(icon["slope"])
            else:
                fitted = fit_slope(args.student, args.models)
                slope[name] = fitted[0]
                print(f"fitted student slope {fitted[0]:.4f} (val dead share {fitted[1]:.3f})")
    if args.refit_out:
        if fitted is None:
            fitted = fit_slope(args.student, args.models)
        payload = json.loads(json.dumps(realtime))
        payload["icon"]["slope"] = round(fitted[0], 4)
        payload["icon"]["val_video"] = VAL_VIDEO
        payload["icon"]["slope_source"] = "verify_icon3_ledger.py MLE on 03-04"
        with open(args.refit_out, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
            fh.write("\n")
        print(f"wrote {args.refit_out}")

    reader = Reader(args.mode, args.student, args.models)
    ctx_session = ort.InferenceSession(
        os.path.join(args.models, "..", "detect", "models", "context_mnv3s_512.onnx"),
        cpu_options(),
        providers=["CPUExecutionProvider"],
    )

    val = {"teacher": None, "student": None}
    if "teacher" in labels:
        val["teacher"] = val_confusion(os.path.join(args.models, "icon3.onnx"), args.models)
    if "student" in labels:
        val["student"] = val_confusion(args.student, args.models)

    report = {"val": val, "slope": slope, "matches": {}}
    for key in [x.strip() for x in args.videos.split(",") if x.strip()]:
        match = MATCHES[key]
        ledgers, frames, hud_frames = run_video(
            match, reader, labels, slope, not args.no_gate, args.emit, args.dx, args.dy,
            ctx_session,
        )
        print(f"\n== {key} {match['video']} {match['start']}-{match['end']} ({match['note']})")
        print(f"   frames {frames}, hud-gated {hud_frames}, truth TK/TD {match['truth'][0]}/{match['truth'][1]}")
        report["matches"][key] = {}
        for name in labels:
            led = ledgers[name]
            print(
                f"   {name:7s} TK {led.team_kills} TD {led.team_deaths} "
                f"(delta {led.team_kills - match['truth'][0]:+d}/{led.team_deaths - match['truth'][1]:+d}) "
                f"personal deaths {led.personal_deaths}"
            )
            if args.emit:
                for at, slot, side in led.events:
                    print(f"      ev {at:.1f} slot {slot} {side}")
            report["matches"][key][name] = {
                "team_kills": led.team_kills,
                "team_deaths": led.team_deaths,
                "personal_deaths": led.personal_deaths,
                "events": [
                    {"t": float(at), "slot": int(slot), "side": str(side)}
                    for at, slot, side in led.events
                ],
            }

    print("\n" + "=" * 78)
    print("VAL 03-04 (student alone, argmax, no tight veto)")
    for name in labels:
        v = val[name]
        print(
            f"  {name:7s} conf {v['confusion']} a2d {v['alive_to_dead']}/{v['alive_n']} "
            f"({v['alive_to_dead_rate'] * 100:.3f}%) d2a {v['dead_to_alive']}/{v['dead_n']} "
            f"({v['dead_to_alive_rate'] * 100:.2f}%)"
        )
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=2)
            fh.write("\n")
        print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
