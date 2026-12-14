"""Write and validate a live-analyzer model manifest.

The JSON Schema next to this file (``model_manifest.schema.json``) is the single
authority for ``<model>.manifest.json``.  This module never repeats a constraint
in Python: it reads the schema, derives the task id and the validation rules from
it, and both writes and checks manifests against it.  That is what keeps the
training/export side and the TypeScript admission loader
(``video-analyzer/live_next/model_manifest.ts``) on one contract instead of two
strings that quietly disagree — the D0 defect where the export wrote
``"task": "assist_marker"`` while the runtime compared against
``"assist-marker"``.

Usage from an export script::

    from model_manifest import build_manifest, write_manifest

    manifest = build_manifest(
        model_id="assist-yolo-v8-c1",
        onnx_path=MODELS / "assist-yolo-v8.onnx",
        width=960,
        height=576,
        classes=1,
        min_confidence=0.45,
        audit=audit,
    )
    write_manifest(MODELS / "assist-yolo-v8.manifest.json", manifest)

    python model_manifest.py --check models/assist-yolo-v8.manifest.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any, Iterable, Mapping

SCHEMA_PATH = Path(__file__).with_name("model_manifest.schema.json")
SCHEMA: dict[str, Any] = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))

_TASK_SCHEMA = SCHEMA["properties"]["task"]
#: The one form new exports must write.
CANONICAL_TASK: str = _TASK_SCHEMA["default"]
#: Already-exported forms the runtime still normalises.
LEGACY_TASKS: tuple[str, ...] = tuple(
    value for value in _TASK_SCHEMA.get("examples", []) if value != CANONICAL_TASK
)
TASK_PATTERN = re.compile(_TASK_SCHEMA["pattern"])
SCHEMA_VERSION: int = SCHEMA["properties"]["schema_version"]["const"]


def canonical_task(task: str) -> str:
    """Fold case and ``-``/``_`` separators, exactly like the TS loader."""
    return re.sub(r"[\s_]+", "-", task.strip().lower())


def is_supported_task(task: str) -> bool:
    return bool(TASK_PATTERN.match(task.strip().lower()))


def file_sha256(path: str | Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def build_manifest(
    *,
    model_id: str,
    onnx_path: str | Path,
    width: int,
    height: int,
    classes: int,
    min_confidence: float,
    audit: Mapping[str, Any],
    task: str = CANONICAL_TASK,
    layout: str = "nchw",
    color_space: str = "rgb",
    scale: float = 1 / 255,
    mean: Iterable[float] = (0.0, 0.0, 0.0),
    std: Iterable[float] = (1.0, 1.0, 1.0),
    output_format: str = "yolo-v8-attributes",
    finite_smoke_passed: bool = True,
) -> dict[str, Any]:
    """Build a manifest that satisfies the shared schema.

    ``onnx_sha256`` is computed from the file, so the manifest cannot describe a
    different set of bytes than the one it is written beside.
    """
    return {
        "schema_version": SCHEMA_VERSION,
        "model_id": model_id,
        "task": task,
        "onnx_sha256": file_sha256(onnx_path),
        "input": {
            "width": int(width),
            "height": int(height),
            "channels": 3,
            "layout": layout,
            "color_space": color_space,
            "normalize": {
                "scale": float(scale),
                "mean": [float(value) for value in mean],
                "std": [float(value) for value in std],
            },
        },
        "output": {
            "format": output_format,
            "classes": int(classes),
            "min_confidence": float(min_confidence),
            "finite_smoke_passed": bool(finite_smoke_passed),
        },
        "audit": dict(audit),
    }


def validate_manifest(raw: Any) -> list[str]:
    """Check ``raw`` against the schema, returning human-readable issues.

    A deliberately small JSON Schema subset (``type``, ``required``, ``const``,
    ``enum``, ``pattern``, ``minLength``, ``minimum``/``maximum`` and
    ``exclusiveMinimum``) — that is all the manifest contract uses, and driving
    it from the file means the two sides cannot drift.
    """
    issues: list[str] = []

    def walk(node: Any, schema: Mapping[str, Any], path: str) -> None:
        expected = schema.get("type")
        if expected == "object":
            if not isinstance(node, dict):
                issues.append(f"{path}: expected an object")
                return
            for key in schema.get("required", []):
                if key not in node:
                    issues.append(f"{path}.{key}: required")
            for key, child in schema.get("properties", {}).items():
                if key in node:
                    walk(node[key], child, f"{path}.{key}")
            return
        if expected == "array":
            if not isinstance(node, list):
                issues.append(f"{path}: expected an array")
                return
            for index, item in enumerate(node):
                walk(item, schema.get("items", {}), f"{path}[{index}]")
            return
        if expected == "string":
            if not isinstance(node, str):
                issues.append(f"{path}: expected a string")
            elif "minLength" in schema and len(node) < schema["minLength"]:
                issues.append(f"{path}: shorter than {schema['minLength']}")
            elif "pattern" in schema and not re.search(schema["pattern"], node):
                issues.append(f"{path}: does not match {schema['pattern']}")
        if expected in ("number", "integer"):
            if isinstance(node, bool) or not isinstance(node, (int, float)):
                issues.append(f"{path}: expected a {expected}")
                return
            if expected == "integer" and float(node) != int(node):
                issues.append(f"{path}: expected an integer")
            if "minimum" in schema and node < schema["minimum"]:
                issues.append(f"{path}: below {schema['minimum']}")
            if "maximum" in schema and node > schema["maximum"]:
                issues.append(f"{path}: above {schema['maximum']}")
            if "exclusiveMinimum" in schema and node <= schema["exclusiveMinimum"]:
                issues.append(f"{path}: must exceed {schema['exclusiveMinimum']}")
        if "const" in schema and node != schema["const"]:
            issues.append(f"{path}: expected {schema['const']!r}, got {node!r}")
        if "enum" in schema and node not in schema["enum"]:
            issues.append(f"{path}: expected one of {schema['enum']}")

    walk(raw, SCHEMA, "$")
    return issues


def write_manifest(path: str | Path, manifest: Mapping[str, Any]) -> Path:
    """Validate then write ``manifest`` as canonical JSON."""
    issues = validate_manifest(manifest)
    if issues:
        raise ValueError("manifest does not satisfy the schema:\n- " + "\n- ".join(issues))
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(
        json.dumps(manifest, indent=2, sort_keys=False) + "\n",
        encoding="utf-8",
    )
    return target


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", metavar="MANIFEST", action="append", default=[])
    parser.add_argument("--print-task", action="store_true")
    args = parser.parse_args(argv)
    if args.print_task:
        print(CANONICAL_TASK)
    failed = False
    for path in args.check:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        issues = validate_manifest(raw)
        if issues:
            failed = True
            print(f"{path}: INVALID", file=sys.stderr)
            for issue in issues:
                print(f"  - {issue}", file=sys.stderr)
            continue
        task = raw["task"]
        if not is_supported_task(task):
            failed = True
            print(f"{path}: unsupported task {task!r}", file=sys.stderr)
            continue
        print(f"{path}: ok (task {canonical_task(task)})")
    if not args.check and not args.print_task:
        parser.print_help()
        return 0
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
