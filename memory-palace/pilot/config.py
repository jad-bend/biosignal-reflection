"""Paths and settings for the pilot: movie-watching days, uploaded by a researcher through the site's
researcher page (?view=researcher) and processed by tools/process_pilot_day.py.

    <data>/pilot/raw/<pid>/<date>/day.json          what the researcher entered (films, recordings)
    <data>/pilot/raw/<pid>/<date>/viewing<n>/*.zip   film n's viewing export (pilot/viewing.py): watcher log, Film Clock,
                                                     ratings, Biosignal Live recording (heart rate, movement, sync flashes)
    <data>/pilot/raw/<pid>/<date>/zoom/...           Zoom recording(s): the screen (mp4) and its sound (mp4, or m4a/mp3)
    <data>/pilot/raw/<pid>/<date>/webcam/...         webcam recording(s), if any: face + the participant's speech
    <data>/pilot/raw/<pid>/<date>/watch/*.csv        optional: Galaxy Watch logger files (docs/WATCH_FORMAT.md)
    <data>/pilot/interim/<pid>/<date>/               cached steps, status.json, report.json, log.txt
    <data>/datasets/pilot/                           the app dataset (docs/DATA_FORMAT.md, "Pilot")

All of <data> is gitignored. Speech-to-text, frame descriptions and events use the OpenAI API with the key
in .env.local; ffmpeg and the watch signals run locally.
"""

from __future__ import annotations

import os
from pathlib import Path

from egolife.config import DATA, ROOT, ffmpeg  # noqa: F401  (shared helpers)

RAW = DATA / "pilot" / "raw"
INTERIM = DATA / "pilot" / "interim"
EXPORT = Path(os.environ.get("PILOT_EXPORT_DIR") or DATA / "datasets" / "pilot")
KINDS = ("zoom", "webcam")  # recordings; viewing exports are viewing1, viewing2, ...
MAX_FILMS = 4


def day_dirs(pid: str, date: str) -> dict[str, Path]:
    return {"raw": RAW / pid / date, "interim": INTERIM / pid / date}


# OpenAI models (override in .env.local)
LLM_MODEL = os.environ.get("PILOT_LLM_MODEL") or os.environ.get("OPENAI_MODEL") or "gpt-5.5"  # events
VLM_MODEL = os.environ.get("PILOT_VLM_MODEL") or LLM_MODEL  # frame descriptions
ASR_MODEL = os.environ.get("PILOT_ASR_MODEL") or "whisper-1"  # needs segment timestamps (verbose_json)
ASR_LANGUAGE = os.environ.get("PILOT_ASR_LANGUAGE", "en")  # empty: detect (it then turns long silences into other languages)
SPEECH_ABOVE_FLOOR_DB = 6  # a transcribed line is kept only where the audio is this much louder than the room's background
WORKERS = int(os.environ.get("PILOT_WORKERS") or 4)  # parallel API calls for frames and speech

# Media
MARGIN_S = 120  # recordings are used from 2 min before a film starts to 2 min after it ends
AUDIO_CHUNK_S = 600  # 10 min of 32 kb/s mono mp3 per transcription call (the API takes 25 MB at most)
SCREEN_EVERY_S = 20  # one screen frame per 20 s (public-domain films only)
FACE_EVERY_S = 30  # one webcam frame per 30 s
FRAMES_PER_CALL = 8
FRAME_WIDTH = 512
KEYFRAMES_PER_EVENT = 3
KEYFRAME_WIDTH = 480

# Events
WINDOW_S = 30  # the event agent reads the film in 30 s lines
EVENT_MIN_S = 240  # the app reflects on moments of 4 to 30 min (manifest "reflect")
EVENT_MAX_S = 900
EVENTS_PER_FILM = (3, 8)
SIGNAL_BIN_S = 10  # heart rate and movement are exported as 10 s means

# awake_hours: the hours whose heart rate sets the participant's usual level; films are often watched late at night
REFLECT = {"min_minutes": 4, "max_minutes": 30, "smoothing_min": 3, "awake_hours": [0, 24]}
