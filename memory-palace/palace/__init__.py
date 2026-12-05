"""Memory Palace data add-on: episodic memories from wearables, annotated with biosignals.

The reflection app (repo root) is the UI; this package is the data side: the DAPPER dataset
export it reads, plus live device recordings. Data lives in <repo>/data/ (gitignored), or in
PALACE_DATA_DIR if set.
"""

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # the biosignal-reflection repo root
DATA_DIR = Path(os.environ.get("PALACE_DATA_DIR") or ROOT / "data").resolve()
