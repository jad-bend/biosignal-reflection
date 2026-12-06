"""Paths and settings for the field study: Aria Gen 1 glasses + Samsung watch, processed locally.

Researchers copy each participant's device files into <data>/study/raw/<pid>/ (gitignored):
    aria/   *.vrs (+ the .json next to each, if the copy method brings it)   tools/pull_aria.py, or by hand
    watch/  *.csv or *.csv.gz, one file per sensor (docs/WATCH_FORMAT.md)
Intermediate files go to <data>/study/interim/<pid>/, the app dataset to <data>/datasets/study/.
Nothing leaves the machine: speech-to-text, frame descriptions and episodes all use local models.
"""

from __future__ import annotations

import os
from datetime import datetime, timezone
from pathlib import Path

from egolife.config import DATA, ffmpeg  # noqa: F401  (shared with the EgoLife conversion)

RAW = Path(os.environ.get("STUDY_RAW_DIR") or DATA / "study" / "raw")
INTERIM = DATA / "study" / "interim"
EXPORT = Path(os.environ.get("STUDY_EXPORT_DIR") or DATA / "datasets" / "study")

# Glasses: what is kept of each recording (the raw .vrs can be archived or deleted afterwards)
VIDEO = {"size": 360, "fps": 5, "crf": 30, "audio_kbps": 32}  # 360 px square, rotated upright
AUDIO_RATE = 16000  # mono WAV for speech-to-text
MOTION_IMU_STEP = 10  # read every 10th IMU sample (1 kHz -> 100 Hz) for head motion

# Local models
ASR_MODEL = os.environ.get("STUDY_ASR_MODEL") or "large-v3-turbo"  # faster-whisper
ASR_LANGUAGE = os.environ.get("STUDY_ASR_LANGUAGE") or None  # None: detect per recording
OLLAMA_URL = os.environ.get("OLLAMA_URL") or "http://localhost:11434"
VLM_MODEL = os.environ.get("STUDY_VLM_MODEL") or "qwen3.5:4b"  # frame descriptions (needs vision)
LLM_MODEL = os.environ.get("STUDY_LLM_MODEL") or "qwen3.5:4b"  # episodes
CAPTION_EVERY_S = 30  # one frame description per 30 s
CAPTION_WIDTH = 448

# Episodes
WINDOW_S = 30
MAX_CAPTION_CHARS = 160
MAX_SPEECH_CHARS = 300
CHUNK_WINDOWS = 120  # at most 60 min of windows per model call
MIN_EPISODE_S = 420  # shorter episodes are merged into a neighbour (7 min: best match to gpt-5.5 on EgoLife, docs/STUDY.md)
CATEGORIES = ["work", "learning", "social", "outdoors", "meal", "leisure", "rest", "exercise", "home", "commute", "errand"]

# Export
EXPORT_BIN_S = 30
KEYFRAMES_PER_EPISODE = 5
KEYFRAME_WIDTH = 480


def tz_offset_min(unix: float, override: int | None = None) -> int:
    """Minutes east of UTC at that moment: STUDY_TZ_OFFSET_MIN, else this machine's local time zone."""
    if override is not None:
        return override
    if os.environ.get("STUDY_TZ_OFFSET_MIN"):
        return int(os.environ["STUDY_TZ_OFFSET_MIN"])
    off = datetime.fromtimestamp(unix, timezone.utc).astimezone().utcoffset()
    return int(off.total_seconds() // 60) if off else 0


def participant_dirs(pid: str) -> dict[str, Path]:
    return {"aria": RAW / pid / "aria", "watch": RAW / pid / "watch", "interim": INTERIM / pid}
