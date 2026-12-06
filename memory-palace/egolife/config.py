"""Paths and settings for the EgoLife conversion (memory-palace/egolife/).

Raw downloads (from huggingface.co/datasets/lmms-lab/EgoLife) live in <data>/egolife/raw/ (gitignored),
or EGOLIFE_DIR if set, laid out as on Hugging Face:
    A1_JAKE/DAY1/DAY1_A1_JAKE_<HHMMSSff>.mp4                      30 s clips, 1408x1408 @ 20 fps
    EgoLifeCap/DenseCaption/A1_JAKE/DAY1/A1_JAKE_DAY1_<HH>000000.srt   first-person captions (Chinese)
    EgoLifeCap/Transcript/A1_JAKE/DAY1/A1_JAKE_DAY1_<HH>000000.srt     speech (Chinese + English)
Intermediate files go to <data>/egolife/interim/, the app dataset to <data>/datasets/egolife/.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # the biosignal-reflection repo root
DATA = Path(os.environ.get("PALACE_DATA_DIR") or ROOT / "data")
EGOLIFE = Path(os.environ.get("EGOLIFE_DIR") or DATA / "egolife" / "raw")
INTERIM = DATA / "egolife" / "interim"
EXPORT = DATA / "datasets" / "egolife"

# EgoLife gives day numbers only. Days are placed on a nominal calendar, starting on a Monday,
# in the recording's time zone (Beijing, UTC+8). The manifest says the dates are nominal.
NOMINAL_DAY1 = "2025-03-03"
TZ_OFFSET_MIN = 480

# Video features (one ffmpeg pass per clip)
MOTION_FPS = 2  # frames per second sampled for camera motion
MOTION_SIZE = 64  # frames are scaled to 64x64 grey before differencing
AUDIO_RATE = 8000  # mono PCM for loudness
LOWRES = {"size": 360, "fps": 10, "crf": 32, "audio_kbps": 32}  # measured, not served to the app

# Episodes (LLM segmentation; results are cached in interim/segments/)
OPENAI_MODEL = os.environ.get("OPENAI_MODEL") or "gpt-5.5"
WINDOW_S = 30  # captions and speech are grouped into 30 s windows before they are sent
MAX_CAPTION_CHARS = 140
MAX_SPEECH_CHARS = 260
CATEGORIES = ["work", "learning", "social", "outdoors", "meal", "leisure", "rest", "exercise", "home", "commute", "errand"]

# Export
EXPORT_BIN_S = 30  # signal bins, same as the DAPPER export
KEYFRAMES_PER_EPISODE = 5
KEYFRAME_WIDTH = 480


def load_env() -> None:
    """Read the repo's .env.local / .env like the app does (server/env.ts): never overriding a variable that is set."""
    for name in (".env.local", ".env"):
        f = ROOT / name
        if not f.exists():
            continue
        for line in f.read_text(encoding="utf-8").splitlines():
            k, sep, v = line.strip().partition("=")
            if sep and k and not k.startswith("#") and k.replace("_", "").isalnum():
                v = v.strip().strip("\"'")
                if v and k not in os.environ:
                    os.environ[k] = v


def ffmpeg() -> str:
    """ffmpeg from FFMPEG, imageio-ffmpeg (pip install imageio-ffmpeg) or PATH."""
    if os.environ.get("FFMPEG"):
        return os.environ["FFMPEG"]
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        exe = shutil.which("ffmpeg")
        if not exe:
            raise SystemExit("ffmpeg not found: pip install imageio-ffmpeg, or set FFMPEG")
        return exe
