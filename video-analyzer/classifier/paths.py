"""Filesystem locations shared by the classifier tools.

Everything is derived from this file or from environment variables, so the
scripts do not depend on the current working directory or on a particular
checkout path.

Environment overrides:

  S3SI_DATA_DIR       datasets (default: ``classifier/data``)
  S3SI_VIDEO_DIR      raw recordings (default: ``recordings`` in the repo)
  S3SI_OLD_VIDEO_DIR  old replays (default: ``recordings-old`` in the repo)
"""

from __future__ import annotations

import os
from pathlib import Path

CLASSIFIER_DIR = Path(__file__).resolve().parent
REPO_ROOT = CLASSIFIER_DIR.parents[1]

DATA_DIR = Path(os.environ.get("S3SI_DATA_DIR") or CLASSIFIER_DIR / "data")
MODELS_DIR = REPO_ROOT / "video-analyzer" / "models_b4"
VIDEO_DIR = Path(os.environ.get("S3SI_VIDEO_DIR") or REPO_ROOT / "recordings")
OLD_VIDEO_DIR = Path(
    os.environ.get("S3SI_OLD_VIDEO_DIR") or REPO_ROOT / "recordings-old"
)
