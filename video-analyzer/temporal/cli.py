"""Command line interface.

Run from ``video-analyzer/``::

    python -m temporal build
    python -m temporal fit --out models/hmm.json
    python -m temporal predict --observations data/generated/m1129.observations.jsonl
    python -m temporal eval --html reports/failure-review.html
    python -m temporal stream --model models/hmm.json < observations.jsonl
    python -m temporal schema

``build`` / ``eval`` / ``stream`` are the only commands the live pipeline needs
to know about.  See ``docs/temporal-eval.md`` for the JSONL contract.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Iterable

from .annotation import MatchAnnotation
from .evaluate import (
    EvalConfig,
    fit_params,
    fit_synthetic,
    predict,
    run_evaluation,
    write_observations,
    write_predictions,
)
from .fusion import OnlineFusion, decode
from .hmm import HMMParams
from .metrics import evaluate_prediction
from .render import NoiseConfig, render_labels, render_sequence
from .schema import FrameObservation, describe_schema, read_jsonl, write_jsonl
from .synth import synthesize, synthesize_many

PACKAGE_ROOT = Path(__file__).resolve().parent
DEFAULT_ANNOTATION = PACKAGE_ROOT / "data" / "annotations" / "m1129.json"
DEFAULT_MODEL = PACKAGE_ROOT / "models" / "hmm.json"
DEFAULT_GENERATED = PACKAGE_ROOT / "data" / "generated"
DEFAULT_REPORTS = PACKAGE_ROOT / "reports"


def _config(args: argparse.Namespace) -> EvalConfig:
    config = EvalConfig()
    if getattr(args, "train_seed", None) is not None:
        config.train_seed = args.train_seed
    if getattr(args, "eval_seed", None) is not None:
        config.eval_seed = args.eval_seed
    if getattr(args, "synthetic", None) is not None:
        config.synthetic_train = args.synthetic
    if getattr(args, "decoder", None):
        config.decoder = args.decoder
    if getattr(args, "train_noise_scale", None) is not None:
        config.train_noise = config.train_noise.scaled(args.train_noise_scale)
    if getattr(args, "eval_noise_scale", None) is not None:
        config.eval_noise = config.eval_noise.scaled(args.eval_noise_scale)
    return config


def cmd_schema(args: argparse.Namespace) -> int:
    payload = describe_schema()
    text = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.out:
        Path(args.out).write_text(text + "\n", encoding="utf-8")
        print(f"wrote {args.out}")
    else:
        print(text)
    return 0


def cmd_build(args: argparse.Namespace) -> int:
    annotation = MatchAnnotation.load(args.annotation)
    noise = NoiseConfig().scaled(args.noise_scale)
    frames = render_sequence(annotation, noise=noise, seed=args.seed)
    labels = render_labels(annotation, frames)
    out = (
        Path(args.out)
        if args.out
        else DEFAULT_GENERATED / f"{annotation.match_id}.observations.jsonl"
    )
    labels_out = (
        Path(args.labels)
        if args.labels
        else out.with_name(out.name.replace(".observations", ".labels"))
    )
    write_jsonl(out, frames)
    labels_out.parent.mkdir(parents=True, exist_ok=True)
    with labels_out.open("w", encoding="utf-8", newline="\n") as handle:
        for frame, label in zip(frames, labels):
            handle.write(json.dumps({"t": frame.t, "state": label}) + "\n")
    counts: dict[str, int] = {}
    for label in labels:
        counts[label] = counts.get(label, 0) + 1
    print(f"match        {annotation.match_id} ({annotation.duration_s:.2f} s)")
    print(f"frames       {len(frames)} at {annotation.frame_rate_hz:g} Hz")
    print(f"labels       {counts}")
    print(f"observations {out}")
    print(f"labels       {labels_out}")
    return 0


def cmd_fit(args: argparse.Namespace) -> int:
    annotation = MatchAnnotation.load(args.annotation)
    config = _config(args)
    if args.synthetic_only:
        params = fit_synthetic(config, args.synthetic_only)
    else:
        exclude = (
            annotation.window(args.exclude_window) if args.exclude_window else None
        )
        params = fit_params(annotation, config, exclude=exclude)
    out = Path(args.out) if args.out else DEFAULT_MODEL
    params.save(out)
    summary = params.summary()
    print(f"model        {out}")
    print(
        f"frames       {params.meta.get('frames')} from "
        f"{params.meta.get('sequences')} sequences"
    )
    print(f"protocol     {params.meta.get('protocol')}")
    print("top transitions")
    for row in summary["top_transitions"][:10]:
        print(f"  {row['from']:>8} -> {row['to']:<8} {row['probability']:.5f}")
    print(
        "overlay reset emission: "
        f"live={summary['overlay_reset']['live']:.6f} "
        f"idle={summary['overlay_reset']['idle']:.6f}"
    )
    return 0


def cmd_predict(args: argparse.Namespace) -> int:
    params = HMMParams.load(args.model)
    frames = list(read_jsonl(args.observations))
    prediction = decode(
        params,
        frames,
        match_id=args.match_id or Path(args.observations).stem,
        decoder=args.decoder,
    )
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(
            json.dumps(
                prediction.to_dict(include_frames=args.frames),
                indent=2,
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
    if args.events:
        events_path = Path(args.events)
        events_path.parent.mkdir(parents=True, exist_ok=True)
        with events_path.open("w", encoding="utf-8", newline="\n") as handle:
            for session in prediction.sessions:
                handle.write(
                    json.dumps(
                        {
                            "type": "session",
                            "session_id": session.session_id,
                            "start": session.start,
                            "end": session.end,
                        }
                    )
                    + "\n"
                )
            for death in prediction.deaths:
                handle.write(
                    json.dumps(
                        {
                            "type": "death",
                            "episode_id": death.episode_id,
                            "session_id": death.session_id,
                            "start": death.start,
                            "end": death.end,
                            "confidence": death.confidence,
                        }
                    )
                    + "\n"
                )
            for kill in prediction.kills:
                handle.write(
                    json.dumps(
                        {
                            "type": "kill_feed",
                            "t": kill.t,
                            "marker": kill.marker,
                            "victim": kill.victim,
                            "session_id": kill.session_id,
                        }
                    )
                    + "\n"
                )
    print(json.dumps(prediction.summary(), indent=2))
    for death in prediction.deaths:
        print(f"death  {death.start:8.2f} - {death.end:8.2f}  p={death.confidence:.3f}")
    for kill in prediction.kills:
        victim = (
            f"  {json.dumps(kill.victim, ensure_ascii=True)}" if kill.victim else ""
        )
        print(f"kill   {kill.t:8.2f}  {kill.marker}{victim}")
    if args.out:
        print(f"wrote {args.out}")
    return 0


def cmd_eval(args: argparse.Namespace) -> int:
    config = _config(args)
    if args.quick:
        config.synthetic_holdout_count = 4
        config.stress_factors = (0.0, 4.0)
    if args.synthetic_holdout is not None:
        config.synthetic_holdout_count = args.synthetic_holdout
    protocols = (
        ("loo", "ablation", "synthetic_only", "stress", "synthetic_holdout")
        if args.protocols == "all"
        else tuple(part.strip() for part in args.protocols.split(",") if part.strip())
    )
    outcome = run_evaluation(args.annotation, config, protocols=protocols)
    out_dir = Path(args.out_dir) if args.out_dir else DEFAULT_REPORTS
    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / "temporal-eval.json"
    json_path.write_text(
        json.dumps(outcome.payload, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    from .report import write_html

    html_path = Path(args.html) if args.html else out_dir / "failure-review.html"
    write_html(outcome, html_path)
    if args.pred:
        write_predictions(args.pred, outcome.headline_prediction)
    if args.observations:
        write_observations(args.observations, outcome.annotation, config)

    payload = outcome.payload
    acceptance_payload = payload.get("acceptance") or {}
    print(f"match        {outcome.annotation.match_id}")
    print(f"acceptance   {'PASS' if acceptance_payload.get('pass') else 'FAIL'}")
    if acceptance_payload:
        for name, value in acceptance_payload["checks"].items():
            print(f"  {name:34} {value}")
    loo = payload["protocols"].get("loo")
    if loo:
        headline = loo["headline"]["metrics"]
        print(
            "headline     sessions {}/{}  deaths {}/{}  kills {}/{}  frame acc {:.4f}".format(
                headline["sessions"]["pred"],
                headline["sessions"]["gt"],
                headline["deaths"]["tp"],
                headline["deaths"]["gt"],
                headline["kills"]["tp"],
                headline["kills"]["gt"],
                headline["frames"]["exact_accuracy"],
            )
        )
    for decoder_row in payload["protocols"].get("ablation", {}).get("rows", []):
        metrics = decoder_row["metrics"]
        print(
            "ablation     {:<8} sessions={} false_resets={} deaths={} (fp {}) frame_acc={:.4f}".format(
                decoder_row["decoder"],
                metrics["sessions"]["pred"],
                metrics["sessions"]["false_resets"],
                metrics["deaths"]["pred"],
                metrics["deaths"]["fp"],
                metrics["frames"]["exact_accuracy"],
            )
        )
    for row in payload["protocols"].get("stress", {}).get("levels", []):
        metrics = row["metrics"]
        print(
            "stress       x{:<4} sessions={} deaths={}/{} kills={}/{} frame_acc={:.4f}".format(
                row["noise_factor"],
                metrics["sessions"]["pred"],
                metrics["deaths"]["tp"],
                metrics["deaths"]["gt"],
                metrics["kills"]["tp"],
                metrics["kills"]["gt"],
                metrics["frames"]["exact_accuracy"],
            )
        )
    print(f"json         {json_path}")
    print(f"html         {html_path}")
    return 0


def cmd_stream(args: argparse.Namespace) -> int:
    params = HMMParams.load(args.model)
    fusion = OnlineFusion(params, match_id=args.match_id)
    source = (
        sys.stdin
        if args.input in (None, "-")
        else Path(args.input).open("r", encoding="utf-8")
    )
    if not args.no_ready:
        print(
            json.dumps(
                {
                    "type": "ready",
                    "model": str(args.model),
                    "frame_rate_hz": params.frame_rate_hz,
                    "states": list(params.states),
                }
            ),
            flush=True,
        )
    try:
        for line_number, line in enumerate(source, 1):
            line = line.strip()
            if not line:
                continue
            try:
                raw = json.loads(line)
                frame = FrameObservation.from_dict(raw)
            except Exception as exc:  # noqa: BLE001 - integration diagnostics
                print(
                    json.dumps(
                        {
                            "type": "error",
                            "line": line_number,
                            "message": str(exc),
                        }
                    ),
                    flush=True,
                )
                return 2
            result = fusion.step(frame)
            if args.frames:
                print(
                    json.dumps(
                        {
                            "type": "frame",
                            "t": result.frame.t,
                            "state": result.frame.state,
                            "posterior": round(result.frame.posterior, 5),
                            "session_id": result.frame.session_id,
                        }
                    ),
                    flush=True,
                )
            for event in result.events:
                # ASCII-safe JSON keeps the stdout contract byte-clean on
                # Windows consoles whose code page cannot encode player names.
                print(json.dumps(event), flush=True)
    finally:
        if source is not sys.stdin:
            source.close()
    for event in fusion.finalize():
        print(json.dumps(event), flush=True)
    print(json.dumps({"type": "eof"}), flush=True)
    return 0


def cmd_synth(args: argparse.Namespace) -> int:
    if args.count == 1:
        annotation = synthesize(args.seed)
        out = (
            Path(args.out)
            if args.out
            else DEFAULT_GENERATED / f"{annotation.match_id}.json"
        )
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(
            json.dumps(annotation.to_dict(), indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        print(
            f"wrote {out} ({annotation.duration_s:.1f} s, "
            f"{len(annotation.deaths)} deaths)"
        )
        return 0
    annotations = synthesize_many(args.count, seed_base=args.seed)
    out_dir = Path(args.out) if args.out else DEFAULT_GENERATED / "synthetic"
    out_dir.mkdir(parents=True, exist_ok=True)
    for annotation in annotations:
        (out_dir / f"{annotation.match_id}.json").write_text(
            json.dumps(annotation.to_dict(), indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
    print(f"wrote {len(annotations)} annotations to {out_dir}")
    return 0


def cmd_selfcheck(args: argparse.Namespace) -> int:
    """Fit and decode the built-in match end-to-end without writing anything."""

    annotation = MatchAnnotation.load(args.annotation)
    config = _config(args)
    params = fit_params(annotation, config)
    prediction, _ = predict(annotation, params, config)
    metrics = evaluate_prediction(prediction, annotation)
    print(json.dumps(metrics["checks"], indent=2))
    print(json.dumps(metrics["sessions"], indent=2))
    return 0 if all(metrics["checks"].values()) else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m temporal",
        description="Online temporal event fusion for Splatoon 3 recordings.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    schema = subparsers.add_parser("schema", help="print the observation JSON contract")
    schema.add_argument("--out", type=Path)
    schema.set_defaults(func=cmd_schema)

    build = subparsers.add_parser("build", help="render observations + labels for a match")
    build.add_argument("--annotation", type=Path, default=DEFAULT_ANNOTATION)
    build.add_argument("--out", type=Path)
    build.add_argument("--labels", type=Path)
    build.add_argument("--seed", type=int, default=7)
    build.add_argument("--noise-scale", type=float, default=1.0)
    build.set_defaults(func=cmd_build)

    fit = subparsers.add_parser("fit", help="fit the HMM from labels")
    fit.add_argument("--annotation", type=Path, default=DEFAULT_ANNOTATION)
    fit.add_argument("--out", type=Path, default=DEFAULT_MODEL)
    fit.add_argument("--exclude-window")
    fit.add_argument("--synthetic", type=int, default=None)
    fit.add_argument("--synthetic-only", type=int, default=0)
    fit.add_argument("--train-seed", type=int)
    fit.add_argument("--decoder", default=None)
    fit.add_argument("--train-noise-scale", type=float)
    fit.set_defaults(func=cmd_fit)

    predict_parser = subparsers.add_parser("predict", help="decode an observation JSONL")
    predict_parser.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    predict_parser.add_argument("--observations", type=Path, required=True)
    predict_parser.add_argument("--out", type=Path)
    predict_parser.add_argument("--events", type=Path)
    predict_parser.add_argument("--match-id")
    predict_parser.add_argument(
        "--decoder", default="online", choices=("online", "viterbi", "argmax")
    )
    predict_parser.add_argument("--frames", action="store_true")
    predict_parser.set_defaults(func=cmd_predict)

    eval_parser = subparsers.add_parser("eval", help="run the evaluation harness")
    eval_parser.add_argument("--annotation", type=Path, default=DEFAULT_ANNOTATION)
    eval_parser.add_argument("--out-dir", type=Path, default=DEFAULT_REPORTS)
    eval_parser.add_argument("--html", type=Path)
    eval_parser.add_argument("--pred", type=Path)
    eval_parser.add_argument("--observations", type=Path)
    eval_parser.add_argument("--protocols", default="all")
    eval_parser.add_argument("--synthetic", type=int, default=None)
    eval_parser.add_argument("--synthetic-holdout", type=int, default=None)
    eval_parser.add_argument("--train-seed", type=int)
    eval_parser.add_argument("--eval-seed", type=int)
    eval_parser.add_argument("--train-noise-scale", type=float)
    eval_parser.add_argument("--eval-noise-scale", type=float)
    eval_parser.add_argument("--decoder", default=None)
    eval_parser.add_argument("--quick", action="store_true")
    eval_parser.set_defaults(func=cmd_eval)

    stream = subparsers.add_parser(
        "stream", help="read observation JSONL on stdin, write events on stdout"
    )
    stream.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    stream.add_argument("--input", type=Path)
    stream.add_argument("--match-id", default="live")
    stream.add_argument("--frames", action="store_true")
    stream.add_argument("--no-ready", action="store_true")
    stream.set_defaults(func=cmd_stream)

    synth = subparsers.add_parser("synth", help="generate synthetic match annotations")
    synth.add_argument("--seed", type=int, default=1000)
    synth.add_argument("--count", type=int, default=1)
    synth.add_argument("--out", type=Path)
    synth.set_defaults(func=cmd_synth)

    selfcheck = subparsers.add_parser("selfcheck", help="fit + decode the built-in match")
    selfcheck.add_argument("--annotation", type=Path, default=DEFAULT_ANNOTATION)
    selfcheck.add_argument("--train-seed", type=int)
    selfcheck.add_argument("--synthetic", type=int, default=None)
    selfcheck.set_defaults(func=cmd_selfcheck)

    return parser


def main(argv: Iterable[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
