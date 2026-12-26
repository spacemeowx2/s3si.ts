"""Hard zero-leakage gate for the 13-clip golden evaluation set.

Training, fine-tuning, sampling and negative-mining scripts under
``video-analyzer/detect/`` must call ``assert_not_golden(inputs)`` before they
read any dataset input.  The guard rejects a candidate input when it matches
the read-only inventory in ``golden_eval_blocklist.json`` by:

* clip ID (e.g. ``m1129``, ``golden-sz-zh``) or match ID,
* media/truth filename basename or stem,
* known path patterns (e.g. ``recordings/golden/*.mkv``), or
* optional SHA-256 of the first 1 MiB of an existing file.

A hit prints a clear diagnostic and fuses the process off with ``sys.exit(1)``.
Read-only evaluation scripts may pass ``allow_eval_only=True``; training,
fine-tuning, sampling and negative-mining callers must never do that.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Iterable, Iterator

ROOT = Path(__file__).resolve().parent
BLOCKLIST_PATH = ROOT / "golden_eval_blocklist.json"
HEAD_HASH_BYTES = 1024 * 1024


class GoldenLeakError(RuntimeError):
    """Raised when an input matches the golden evaluation set."""


def _iter_strings(value: Any) -> Iterator[str]:
    if value is None:
        return
    if isinstance(value, (str, os.PathLike)):
        yield os.fspath(value)
        return
    if isinstance(value, dict):
        for item in value.values():
            yield from _iter_strings(item)
        return
    if isinstance(value, (list, tuple, set, frozenset)):
        for item in value:
            yield from _iter_strings(item)
        return
    if isinstance(value, bytes):
        return
    yield str(value)


def _sha256_head(path: Path, limit: int = HEAD_HASH_BYTES) -> str:
    digest = hashlib.sha256()
    remaining = limit
    with path.open("rb") as handle:
        while remaining > 0:
            chunk = handle.read(min(65536, remaining))
            if not chunk:
                break
            digest.update(chunk)
            remaining -= len(chunk)
    return digest.hexdigest()


def load_blocklist(path: Path | str = BLOCKLIST_PATH) -> dict[str, Any]:
    """Load and compile the read-only golden blocklist."""
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    clips = payload.get("clips") or []
    if not clips:
        raise RuntimeError(f"golden blocklist {path} has no clips")

    tokens: dict[str, str] = {}
    hashes: dict[str, str] = {}

    def add_token(token: str | None, label: str) -> None:
        if not token:
            return
        key = token.strip().casefold()
        if key:
            tokens.setdefault(key, label)

    for clip in clips:
        clip_id = str(clip["id"])
        add_token(clip_id, f"clip ID {clip_id}")
        match_id = clip.get("match_id")
        if match_id:
            match_id = str(match_id)
            add_token(match_id, f"match ID {match_id}")
            add_token(match_id.replace("_", "-"), f"match ID {match_id}")
            add_token(match_id.replace("_", " "), f"match ID {match_id}")
        for basename in clip.get("basenames") or []:
            add_token(basename, f"golden basename {basename} ({clip_id})")
        for stem in clip.get("stems") or []:
            add_token(stem, f"golden stem {stem} ({clip_id})")
        for known_path in clip.get("paths") or []:
            add_token(known_path, f"golden path {known_path} ({clip_id})")
            base = str(known_path).replace("\\", "/").rsplit("/", 1)[-1]
            add_token(base, f"golden basename {base} ({clip_id})")
            stem = base.rsplit(".", 1)[0] if "." in base else base
            add_token(stem, f"golden stem {stem} ({clip_id})")
        truth = clip.get("truth")
        if truth:
            base = str(truth).replace("\\", "/").rsplit("/", 1)[-1]
            add_token(base, f"golden truth basename {base} ({clip_id})")
            stem = base.rsplit(".", 1)[0] if "." in base else base
            add_token(stem, f"golden truth stem {stem} ({clip_id})")
        digest = clip.get("head_1mb_sha256")
        if digest:
            hashes[str(digest).lower()] = clip_id

    # The deployment corpus is separate from the original template. Include
    # partial recordings and held-out clips even if someone renames them.
    if Path(path).resolve() == BLOCKLIST_PATH.resolve():
        suite = json.loads((ROOT.parent / "eval/release_suite.json").read_text(encoding="utf-8"))
        for role in ("full", "partial", "validation"):
            for index, row in enumerate(suite[role]):
                hashes[row["head_1mb_sha256"]] = f"release {role} {index + 1}"
                hashes[row["truth_sha256"]] = f"release {role} label {index + 1}"

    token_pattern = re.compile(
        r"(?<![a-z0-9])(?:"
        + "|".join(re.escape(token) for token in sorted(tokens, key=len, reverse=True))
        + r")(?![a-z0-9])",
        re.IGNORECASE,
    )
    path_patterns = [
        re.compile(pattern, re.IGNORECASE)
        for pattern in (payload.get("path_patterns") or [])
    ]
    return {
        "clips": clips,
        "tokens": tokens,
        "token_pattern": token_pattern,
        "path_patterns": path_patterns,
        "hashes": hashes,
    }


def _normalize(candidate: str) -> str:
    return candidate.replace("\\", "/").strip()


def find_golden_hits(
    inputs: Any,
    *,
    blocklist_path: Path | str = BLOCKLIST_PATH,
) -> list[str]:
    """Return human-readable reasons for every golden-set match, or ``[]``."""
    compiled = load_blocklist(blocklist_path)
    tokens: dict[str, str] = compiled["tokens"]
    token_pattern: re.Pattern[str] = compiled["token_pattern"]
    path_patterns: list[re.Pattern[str]] = compiled["path_patterns"]
    hashes: dict[str, str] = compiled["hashes"]

    hits: list[str] = []
    seen: set[str] = set()
    hash_cache: dict[str, str | None] = {}

    def record(candidate: str, reason: str) -> None:
        key = f"{candidate}\0{reason}"
        if key in seen:
            return
        seen.add(key)
        hits.append(f"{candidate!r}: {reason}")

    for raw in _iter_strings(inputs):
        candidate = raw.strip()
        if not candidate:
            continue
        normalized = _normalize(candidate)
        lowered = normalized.casefold()
        basename = lowered.rsplit("/", 1)[-1]
        stem = basename.rsplit(".", 1)[0] if "." in basename else basename

        for label, value in (("basename", basename), ("stem", stem)):
            if value in tokens:
                record(candidate, f"{label} matches {tokens[value]}")

        for pattern in path_patterns:
            if pattern.search(normalized):
                record(candidate, f"path matches golden pattern {pattern.pattern}")

        match = token_pattern.search(normalized)
        if match:
            token = match.group(0).casefold()
            label = tokens.get(token)
            if label is None:
                for known, known_label in tokens.items():
                    if known in token:
                        label = known_label
                        break
            record(candidate, f"contains {label or match.group(0)}")

        if hashes:
            try:
                path = Path(candidate)
                is_file = path.is_file()
            except OSError:
                is_file = False
            if is_file:
                key = str(path.resolve())
                if key not in hash_cache:
                    try:
                        hash_cache[key] = _sha256_head(path)
                    except OSError:
                        hash_cache[key] = None
                digest = hash_cache[key]
                if digest and digest in hashes:
                    record(
                        candidate,
                        f"first {HEAD_HASH_BYTES // (1024 * 1024)} MiB SHA-256 "
                        f"matches golden clip {hashes[digest]}",
                    )

    return hits


def assert_not_golden(
    inputs: Any,
    *,
    allow_eval_only: bool = False,
    blocklist_path: Path | str = BLOCKLIST_PATH,
) -> None:
    """Refuse to continue when any input belongs to the golden evaluation set.

    ``inputs`` may be a path/string, a list/tuple/set of paths, or a dict/row
    (such as a manifest JSON object).  When ``allow_eval_only=True`` the check
    is skipped for explicit read-only evaluation callers.
    """
    if allow_eval_only:
        return
    hits = find_golden_hits(inputs, blocklist_path=blocklist_path)
    if not hits:
        return
    message = (
        "GOLDEN-SET ZERO-LEAKAGE GATE: refusing training/sampling input "
        "matched the 13-clip golden evaluation set:\n  - " + "\n  - ".join(hits)
    )
    error = GoldenLeakError(message)
    try:
        raise error
    except GoldenLeakError as exc:
        print(f"[golden_guard] {exc}", file=sys.stderr)
    sys.exit(1)


def main(argv: Iterable[str]) -> None:
    paths = list(argv)
    if not paths:
        print("usage: python golden_guard.py <path-or-id> ...", file=sys.stderr)
        sys.exit(2)
    assert_not_golden(paths)
    print(f"[golden_guard] OK: {len(paths)} input(s) are outside the golden set")


if __name__ == "__main__":
    main(sys.argv[1:])
