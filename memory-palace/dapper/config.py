"""Paths, time zone and every threshold used by the DAPPER pipeline (DAPPER_PIPELINE.md).

All participant data and outputs live under <repo>/data/dapper/ (gitignored), or DAPPER_DIR if set:
    *.zip              untouched Synapse downloads (never modified)
    extracted/         unzipped psych/pre-test/scripts + 1 Hz physiology only
    interim/           cleaned parquet
    processed/         episodes.jsonl, days.jsonl, description_meta.json
    reports/           readme notes, schema check, discrepancies, validation
The app-facing export goes to <repo>/data/datasets/dapper/ (PALACE_DATA_DIR/datasets/dapper if set).
"""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # the biosignal-reflection repo root
DATA = Path(os.environ.get("PALACE_DATA_DIR") or ROOT / "data")
DAPPER = Path(os.environ.get("DAPPER_DIR") or DATA / "dapper")
RAW = DAPPER  # the zips as downloaded
EXTRACTED = DAPPER / "extracted"
INTERIM = DAPPER / "interim"
PROCESSED = DAPPER / "processed"
REPORTS = DAPPER / "reports"
PALACE_EXPORT = DATA / "datasets" / "dapper"  # Memory Palace dataset (gitignored)

ESM_XLSX = EXTRACTED / "Psychol_Rec" / "ESM.xlsx"
DRM_XLSX = EXTRACTED / "Psychol_Rec" / "DRM.xlsx"
TRAIT_XLS = EXTRACTED / "Pre-test" / "trait.xls"
PHYSIO_DIR = EXTRACTED / "Physiol_Rec"

# Timestamps are naive local time in Asia/Shanghai (UTC+8). We never convert the parquet
# files to UTC; only the Memory Palace export turns them into epoch seconds (+ offset).
TZ_NAME = "Asia/Shanghai"
TZ_OFFSET_MIN = 480

# --- ESM / DRM -----------------------------------------------------------------------------
ESM_WINDOW_MIN = 30  # an ESM report covers the 30 min before the participant started answering
EARLY_MORNING_HOUR = 6  # DRM events starting before 06:00 are flagged early_morning
DRM_EVENTS_EXPECTED = (6, 9)  # per participant-night

# --- device floors (Physiol_Rec/README.txt) ------------------------------------------------
HR_FLOOR = 40.0  # no valid HR, or a true value < 40
# The spec says 0.00624 uS; the files hold 0.0061038881767686 (see reports/discrepancies.md).
GSR_FLOOR = 0.0061038881767686
GSR_FLOOR_TOL = 1e-6

# --- window features -----------------------------------------------------------------------
COVERAGE_MIN = 0.5  # below this fraction of valid seconds, features are left empty (no imputation)
GRAVITY = 9.81  # the motion column is RMS acceleration *including* gravity (~9.8 at rest)
EXERTION_MOTION_DYN = 1.0  # mean |motion - g| (m/s^2) above which a window counts as physical exertion
SCR_MIN_RISE_US = 0.05  # skin-conductance response: a monotonic rise of >= 0.05 uS ...
SCR_MAX_RISE_S = 10  # ... reached within <= 10 s of 1 Hz samples
SCR_REFRACTORY_S = 5  # peaks closer than this are counted once

# --- recall-gap flags (DRM - ESM) ----------------------------------------------------------
AMPLIFY_NA = 1.0  # amplified_negative: NA delta >= +1 ...
AMPLIFY_VALENCE = -1.0  # ... or valence delta <= -1
AMPLIFY_AROUSAL = 1.0  # amplified_arousal: arousal delta >= +1
# softened: the reverse of amplified_negative (NA delta <= -1 or valence delta >= +1)

# --- Memory Palace export ------------------------------------------------------------------
EXPORT_BIN_S = 30  # day-view signals are 30 s means of valid 1 Hz samples
