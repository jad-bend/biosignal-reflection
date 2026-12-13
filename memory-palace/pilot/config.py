"""Paths and settings for the pilot: movie-watching days, uploaded by a researcher through the site's
researcher page (?view=researcher) and processed by tools/process_pilot_day.py.

    <data>/pilot/raw/<pid>/<date>/day.json          what the researcher entered (films, recordings)
    <data>/pilot/raw/<pid>/<date>/viewing<n>/        film n's viewing export (pilot/viewing.py), the .zip or its files: watcher
                                                     log, Film Clock, ratings, Biosignal Live recording (heart rate, movement)
    <data>/pilot/raw/<pid>/<date>/zoom/...           the Zoom recording (mp4); pilot/zoom.py cuts out its timestamp, the
                                                     participant's thumbnail and the sound
    <data>/pilot/layouts/<pid>.json                  optional: fixed Zoom boxes for one participant's setup (pilot/zoom.py)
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
CLIPS = True  # public-domain films: a playable clip of each moment (its film position), for re-watching in the app
CLIP_HEIGHT = 720

# Zoom recording (pilot/zoom.py): only Zoom's timestamp, the participant's thumbnail and the sound are cut out of it.
# Tuned on each researcher's own setup; a participant's layout file (LAYOUTS/<pid>.json, written by
# `python -m pilot.zoom check <recording> --save-layout <file>`) fixes the boxes instead of finding them.
LAYOUTS = DATA / "pilot" / "layouts"
MOVIENET_DIR = Path(os.environ.get("MOVIENET_DIR") or DATA / "movienet")  # a local copy of MovieNet, if any (pilot/movienet.py)
ZOOM = {
    "stamp_search": [0.75, 0.9, 0.25, 0.1],  # where Zoom's timestamp is looked for: x, y, w, h as fractions of the frame
    "stamp_bright": 150,  # the timestamp's digits are at least this bright (0-255 grey)
    "stamp_window_s": 16,  # seconds of the stamp read near the start and near the end (at least 11: all ten digits pass)
    "strip_black": 24,  # Zoom's strip beside the shared screen is darker than this (0-255 grey)
    "tile_aspect": 16 / 9,  # Zoom's thumbnail
    "name_box": [0, 0.82, 0.5, 0.18],  # where Zoom writes the name in the thumbnail (fractions of it), blacked out
    "face_crf": 20,  # quality of the cut-out thumbnail video (x264; lower is better and bigger)
    "voice_kbps": 32,  # the cut-out sound: mono 16 kHz mp3, what speech-to-text needs
}

# Events
WINDOW_S = 30  # the event agent reads the film in 30 s lines
EVENT_MIN_S = 180  # film scenes: moments of 3 to 6 min (was 4 to 15); the app reflects on 3 to 30 min (manifest "reflect")
EVENT_MAX_S = 360
EVENTS_PER_FILM = (3, 8)
SIGNAL_BIN_S = 10  # heart rate and movement are exported as 10 s means

# Emotion estimate from the body (pilot/emotion.py): biosignal-live/model's best 7-class models (5 min window, every minute).
# The weights stay out of git (trained in part on EmoWatch, unpublished).
EMOTION_MODELS_DIR = Path(os.environ.get("EMOTION_MODELS_DIR") or DATA / "models" / "emotion")
# The first file found per target is used: the 1-minute 5-class models (emotion-models-1min.zip), else the 7-class ones.
EMOTION_MODELS = {"arousal": ["arousal_5class_w60.lr.json", "arousal_7class.lr.json"],
                  "valence": ["valence_5class_w60.lr.json", "valence_7class.lr.json"]}
# Each participant's own 7-class models, by participant id (tools/personalize_emotion.py; these are committed)
EMOTION_PERSONAL_DIR = Path(os.environ.get("EMOTION_PERSONAL_DIR") or EMOTION_MODELS_DIR / "personal")
# The copy committed in the repo, which the hosted image has too (.dockerignore lets it in), for when the data folder
# (the bucket, when hosted) has no models for the participant
EMOTION_PERSONAL_REPO_DIR = ROOT / "data" / "models" / "emotion" / "personal"
EMOTION_PERSONAL_MODELS = {"arousal": "arousal_7class.lr.json", "valence": "valence_7class.lr.json"}
EMOTION_STEP_S = 60
EMOTION_MIN_CALIBRATION_MIN = 10  # usable minutes needed to normalise the features for this person
# biosignal-live/model/results/summary_lr.json "main": leave-one-subject-out (157 people) and the WESAD external test (PPG)
EMOTION_ACCURACY = {
    "arousal": {"loso_auroc_7class": 0.564, "loso_auroc_high_vs_low": 0.607, "loso_within_one_class": 0.363,
                "wesad_auroc_stress_vs_baseline": 0.885, "plain": "a little better than chance at telling calmer from more aroused minutes"},
    "valence": {"loso_auroc_7class": 0.519, "loso_auroc_high_vs_low": 0.505, "plain": "at chance: not used"},
}
# The 1-minute models' own evaluation (meta.evaluation in their files: 157 people leave-one-out, WESAD wrist PPG)
if (EMOTION_MODELS_DIR / EMOTION_MODELS["arousal"][0]).exists():
    EMOTION_ACCURACY = {
        "arousal": {"loso_auroc_5class": 0.553, "loso_auroc_high_vs_low": 0.600, "wesad_auroc_stress_vs_baseline": 0.793,
                    "window": "1 min", "plain": "a little better than chance at telling calmer from more aroused minutes"},
        "valence": {"loso_auroc_5class": 0.513, "loso_auroc_high_vs_low": 0.503, "plain": "at chance: not used"},
    }
EMOTION_NOTE = ("An estimate from heart rate and heart rate variability, weak for one person: use it to ask, never to tell "
                "them how they felt. Valence is at chance and is not used.")
# Each person's own arousal model (pilot/personal.py): ridge towards the general model, from their earlier films' ratings
PERSONAL = {"min_pairs": 10, "ridge": 10.0, "around_s": 60}
# A rating and the body disagree when the rating is at one end (1-5) and the body sits clearly at the other
MISMATCH = {"rated_high": 4.0, "rated_low": 2.0, "hr_z": 0.5, "arousal_est_gap": 0.4, "around_s": 120}

# awake_hours: the hours whose heart rate sets the participant's usual level; films are often watched late at night
REFLECT = {"min_minutes": 3, "max_minutes": 30, "smoothing_min": 1, "awake_hours": [0, 24]}

# The single reflection agent (memory-palace/agent): one smolagents agent per task (plan, reply, insight)
AGENT_MODEL = os.environ.get("AGENT_MODEL") or os.environ.get("OPENAI_MODEL") or "gpt-5.5"
AGENT_EFFORT = os.environ.get("AGENT_EFFORT") or "low"  # reasoning effort (the classic guide uses medium; replies must come back within seconds)
AGENT_MAX_STEPS = {"plan": 8, "reply": 5, "insight": 3, "update_model": 3}
AGENT_PLAN_MAX = 6  # moments in a plan
AGENT_MAX_INSIGHTS = 50  # kept on the profile
