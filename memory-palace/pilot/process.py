"""Process one participant's study day (two films) into the pilot dataset.

    python tools/process_pilot_day.py --pid P01 --date 2026-12-11

Reads what the researcher uploaded (config.py) and goes through these steps, writing progress to
interim/<pid>/<date>/status.json (the researcher page shows it). Each step's output is cached there, so a re-run
only redoes what changed (new files, other times, other models).

  1 check    the form and the files; when each recording started
  2 watch    Galaxy Watch heart rate and movement
  3 labels   the emotion labels taken while watching
  4 screen   where the film plays in the Zoom recording; MovieNet films are masked in a copy of it
  5 speech   speech-to-text (OpenAI): the participant (webcam) and the film's sound (Zoom)
  6 frames   descriptions (OpenAI): what is on screen (public-domain films only) and the participant's face
  7 events   the film's emotional events for this participant (OpenAI)
  8 export   the day file, keyframes, manifest
"""

from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import shutil
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from . import config as C
from . import labels as L
from . import media as M
from . import openai_api as AI
from . import watch as W

STEPS = [("check", "Check the uploads"), ("watch", "Watch signals"), ("labels", "Emotion labels"),
         ("screen", "Find and mask the film on screen"), ("speech", "Speech to text"), ("frames", "Describe frames"),
         ("events", "Find emotional events"), ("export", "Write the day")]


# ---------------------------------------------------------------- status

class Status:
    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.RLock()
        self.doc = {"state": "running", "pid": os.getpid(), "started_at": _now(), "finished_at": None, "step": None,
                    "steps": [{"id": i, "label": lab, "state": "pending", "detail": ""} for i, lab in STEPS],
                    "warnings": [], "error": None, "result": None, "usage": {"input_tokens": 0, "output_tokens": 0, "audio_s": 0}}
        self.write()

    def write(self):
        with self.lock:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.doc, indent=1, ensure_ascii=False), encoding="utf-8")
            for attempt in range(5):  # Windows: the server may be reading it right now
                try:
                    tmp.replace(self.path)
                    break
                except PermissionError:
                    time.sleep(0.1)

    def step(self, sid: str, state: str = "running", detail: str = ""):
        with self.lock:
            for s in self.doc["steps"]:
                if s["id"] == sid:
                    s["state"], s["detail"] = state, detail
            if state == "running":
                self.doc["step"] = sid
            self.write()
        print(f"[{sid}] {state} {detail}", flush=True)

    def warn(self, msg: str):
        with self.lock:
            if msg not in self.doc["warnings"]:
                self.doc["warnings"].append(msg)
                print(f"  warning: {msg}", flush=True)
                self.write()

    def usage(self, u: dict):
        with self.lock:
            for k, v in u.items():
                self.doc["usage"][k] = self.doc["usage"].get(k, 0) + v


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _key(*parts) -> str:
    return hashlib.sha1(json.dumps(parts, sort_keys=True, default=str).encode()).hexdigest()[:12]


def _cached(path: Path, key: str):
    if path.exists():
        d = json.loads(path.read_text(encoding="utf-8"))
        if d.get("key") == key:
            return d["value"]
    return None


def _store(path: Path, key: str, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"key": key, "value": value}, ensure_ascii=False), encoding="utf-8")
    return value


def n_(k: int, word: str) -> str:
    """3 lines, 1 line"""
    return f"{k} {word}" if k == 1 else f"{k} {word}s"


def mmss(s: float) -> str:
    s = max(0, int(round(s)))
    return f"{s // 60}:{s % 60:02d}"


def parse_mmss(s: str) -> float | None:
    try:
        parts = [float(p) for p in str(s).strip().split(":")]
    except ValueError:
        return None
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    return None


# ---------------------------------------------------------------- 1 check

def local_unix(date: str, hhmm: str, tz_min: int) -> float:
    y, m, d = (int(x) for x in date.split("-"))
    parts = [int(float(p)) for p in hhmm.split(":")]
    h, mi, s = (parts + [0, 0])[:3]
    return datetime(y, m, d, h, mi, s, tzinfo=timezone(timedelta(minutes=tz_min))).timestamp()


def check(form: dict, raw: Path, interim: Path, st: Status) -> tuple[list[dict], dict]:
    """films [{index, title, ..., start, end}] and recordings {kind: [{name, path, start, start_source, duration_s, ...}]}"""
    date, tz = form["date"], int(form["tz_offset_min"])
    films = []
    for i, f in enumerate(form.get("films", []), 1):
        if not f.get("title") or not f.get("start") or not f.get("end"):
            raise ValueError(f"Film {i}: title, start and end time are needed")
        s, e = local_unix(date, f["start"], tz), local_unix(date, f["end"], tz)
        if e <= s:
            e += 86400  # past midnight
        films.append({**f, "index": i, "start_unix": s, "end_unix": e, "masked": f.get("source") != "public-domain"})
    if not films:
        raise ValueError("No films entered")
    recs: dict[str, list[dict]] = {k: [] for k in C.KINDS}
    overrides = form.get("recordings") or {}
    for kind in ("zoom", "webcam"):
        for p in sorted((raw / kind).glob("*")) if (raw / kind).exists() else []:
            if p.suffix.lower() not in M.VIDEO_EXT | M.AUDIO_EXT or p.name.endswith(".part"):
                continue
            stat = p.stat()
            key = _key(p.name, stat.st_size, int(stat.st_mtime))
            info = _cached(interim / "probe" / f"{kind}_{p.name}.json", key) or _store(interim / "probe" / f"{kind}_{p.name}.json", key, M.probe(p))
            given = (overrides.get(f"{kind}/{p.name}") or {}).get("start")
            if given:
                start, src = local_unix(date, given, tz), "entered on the upload page"
            elif (t := M.start_from_name(p.name, tz)) is not None:
                start, src = t, "file name"
            elif info["created_unix"]:
                start, src = info["created_unix"], "file's creation time"
            else:
                start, src = films[0]["start_unix"], "assumed: film 1's start (enter it on the upload page if wrong)"
                st.warn(f"{kind}/{p.name}: start time unknown, so assumed to be film 1's start. Enter it on the upload page and reprocess.")
            end = start + info["duration_s"]
            if not any(start < f["end_unix"] and end > f["start_unix"] for f in films):
                st.warn(f"{kind}/{p.name} ({_clock(start, tz)}–{_clock(end, tz)}, start from {src}) does not overlap either film: check its start time")
            recs[kind].append({"name": p.name, "path": p, "start": start, "start_source": src, **info})
    if not recs["zoom"]:
        st.warn("No Zoom recording: events rely on labels, speech and the watch only")
    if not recs["webcam"]:
        st.warn("No webcam recording: the participant's speech and face are missing")
    return films, recs


def _clock(t: float, tz: int) -> str:
    return (datetime.fromtimestamp(t, timezone.utc) + timedelta(minutes=tz)).strftime("%H:%M:%S")


def overlap(rec: dict, t0: float, t1: float) -> tuple[float, float] | None:
    """The part of [t0, t1) (unix) inside a recording, as seconds into the file."""
    a, b = max(t0, rec["start"]), min(t1, rec["start"] + rec["duration_s"])
    return (a - rec["start"], b - rec["start"]) if b - a > 1 else None


# ---------------------------------------------------------------- 2 watch

def watch_signals(raw: Path, date: str, tz: int, st: Status) -> dict:
    series = W.load(raw / "watch")
    if "hr" not in series:
        st.warn("No Galaxy Watch heart rate (hr_*.csv) found: the reflection needs it to compare the sketch with the body")
    base = int(local_unix(date, "00:00", tz))
    out = {}
    specs = {"hr": ("Heart rate", "bpm", "Galaxy Watch PPG", 1), "motion": ("Movement", "m/s²", "Galaxy Watch accelerometer", 3)}
    for sid, (label, unit, source, digits) in specs.items():
        if sid not in series:
            continue
        day = W.on_day(series[sid], base)
        smp = []
        for b in range(86400 // C.SIGNAL_BIN_S):
            seg = day[b * C.SIGNAL_BIN_S:(b + 1) * C.SIGNAL_BIN_S]
            ok = np.isfinite(seg)
            if ok.sum() >= C.SIGNAL_BIN_S / 3:
                smp.append([base + b * C.SIGNAL_BIN_S + C.SIGNAL_BIN_S // 2, round(float(seg[ok].mean()), digits)])
        if smp:
            out[sid] = {"label": label, "unit": unit, "source": source, "simulated": False, "samples": smp}
    return out


# ---------------------------------------------------------------- 4 screen

def screen(films: list[dict], recs: dict, interim: Path, st: Status) -> dict:
    """{(recording name, film index): [x, y, w, h]} where the film plays; masked copies for MovieNet films."""
    regions, boxes = {}, {}
    for r in recs["zoom"]:
        if not r["video"]:
            continue
        for f in films:
            span = overlap(r, f["start_unix"], f["end_unix"])
            if not span:
                continue
            key = _key(r["name"], r["duration_s"], r["start"], span)
            cache = interim / "screen" / f"region_{r['name']}_{f['index']}.json"
            reg = _cached(cache, key)
            if reg is None:
                reg = _store(cache, key, M.film_region(r["path"], r["video"], span[0], span[1] - span[0]) or [0, 0, *r["video"]])
            regions[(r["name"], f["index"])] = reg
            if f["masked"]:
                boxes.setdefault(r["name"], []).append((span[0], span[1], reg))
            if reg == [0, 0, *r["video"]]:
                st.warn(f"{r['name']}, film {f['index']}: could not find where the film plays; using the whole screen")
    for r in recs["zoom"]:
        if r["name"] not in boxes:
            continue
        out = interim / "masked" / f"{Path(r['name']).stem}_masked.mp4"
        key = _key(r["name"], r["duration_s"], boxes[r["name"]])
        if _cached(out.with_suffix(".json"), key) is None or not out.exists():
            st.step("screen", "running", f"masking {r['name']} (re-encoding; this takes a while)")
            M.mask(r["path"], out, boxes[r["name"]])
            # one frame from the middle of each masked stretch, for the researcher to check
            for a, z, _ in boxes[r["name"]]:
                M.frame_at(out, (a + z) / 2, interim / "masked" / f"{Path(r['name']).stem}_check_{int(a)}.jpg", 640)
            _store(out.with_suffix(".json"), key, {"boxes": boxes[r["name"]]})
    return regions


# ---------------------------------------------------------------- 5 speech

def speech(films: list[dict], recs: dict, interim: Path, st: Status) -> dict:
    """{"you": [{t0, t1, text}], "film": [...]} in unix seconds. Film sound comes from the Zoom recording, the
    participant from the webcam; webcam lines that match the film's sound at the same moment are the speakers, not them."""
    jobs = []
    for kind in ("webcam", "zoom"):
        for r in recs[kind]:
            if not r["audio"]:
                continue
            for f in films:
                span = overlap(r, f["start_unix"] - C.MARGIN_S, f["end_unix"] + C.MARGIN_S)
                if not span:
                    continue
                for a in np.arange(span[0], span[1], C.AUDIO_CHUNK_S):
                    jobs.append((kind, r, f, float(a), float(min(C.AUDIO_CHUNK_S, span[1] - a))))
    done = [0]

    def run(job):
        kind, r, f, a, dur = job
        key = _key(r["name"], r["duration_s"], r["start"], a, dur, C.ASR_MODEL, C.ASR_LANGUAGE, C.SPEECH_ABOVE_FLOOR_DB, "voiced-2", AI.FAKE)
        cache = interim / "speech" / f"{kind}_{r['name']}_{int(a)}.json"
        mp3 = interim / "speech" / f"{kind}_{r['name']}_{int(a)}.mp3"
        x = M.pcm(mp3) if M.extract_audio(r["path"], a, dur, mp3) else np.array([], dtype=np.float32)
        mp3.unlink(missing_ok=True)
        db = M.levels(x)
        segs = _cached(cache, key)
        if segs is None:
            segs = _store(cache, key, transcribe_voiced(x, db, mp3.with_suffix(".wav"), st))
        segs = clean_speech(segs, db)
        done[0] += 1
        st.step("speech", "running", f"{done[0]} of {len(jobs)} audio chunks")
        return kind, [{"t0": r["start"] + a + s["t0"], "t1": r["start"] + a + s["t1"], "text": s["text"]} for s in segs]

    with ThreadPoolExecutor(C.WORKERS) as ex:
        results = list(ex.map(run, jobs))
    film = sorted((s for k, segs in results if k == "zoom" for s in segs), key=lambda s: s["t0"])
    heard = sorted((s for k, segs in results if k == "webcam" for s in segs), key=lambda s: s["t0"])
    you = [s for s in heard if not _from_film(s, film)]
    if heard and not film:
        st.warn("No film sound to compare with: webcam speech may include the film's dialogue")
    return {"you": you, "film": film, "removed_as_film": len(heard) - len(you)}


def transcribe_voiced(x: np.ndarray, db: np.ndarray, wav: Path, st: Status) -> list[dict]:
    """Speech-to-text of only the audible parts of a chunk, with times mapped back to the chunk."""
    parts = M.voiced(db, C.SPEECH_ABOVE_FLOOR_DB)
    if not parts:
        return []
    starts = M.keep_parts(x, parts, wav)
    try:
        segs = AI.transcribe(wav)
    finally:
        wav.unlink(missing_ok=True)
    st.usage({"audio_s": round(sum(b - a for a, b in parts), 1)})

    def back(t: float, end: bool) -> float:
        """A time in the cut audio -> the chunk. In a gap: the end of the part before (for an end) or the next part's start."""
        i = int(np.searchsorted(starts, t, side="right") - 1)
        if i < 0:
            return parts[0][0]
        a, b = parts[i]
        if t - starts[i] <= b - a:
            return a + (t - starts[i])
        return b if end or i + 1 == len(parts) else parts[i + 1][0]

    return [{"t0": round(back(s["t0"], False), 2), "t1": round(back(s["t1"], True), 2), "text": s["text"]} for s in segs]


# what speech-to-text says over silence or music (subtitle credits it learned from video)
STOCK = re.compile(r"(thanks?( you)? (so much )?for watching|please subscribe|like and subscribe|subtitles? (by|from)|"
                   r"transcri(bed|ption) by|amara\.org|see you (in the )?next (time|video)|resemblance to actual (people|persons)|work of fiction|^(thank you|you|bye)\.?$|diolch)", re.I)


def clean_speech(segs: list[dict], db: np.ndarray, step_s: float = 0.1) -> list[dict]:
    """Drop what speech-to-text made up: lines over audio no louder than the room's background, stock phrases,
    and lines repeated word for word (it loops on long silences)."""
    floor = float(np.percentile(db, 20)) if len(db) else None
    out, seen = [], set()
    for s in segs:
        norm = re.sub(r"[^a-z0-9 ]", "", s["text"].lower()).strip()
        if not norm or STOCK.search(s["text"]) or norm in seen:
            continue
        if floor is not None and s["t1"] > s["t0"]:
            seg = db[int(s["t0"] / step_s): max(int(s["t0"] / step_s) + 1, int(s["t1"] / step_s))]
            if len(seg) and float(np.percentile(seg, 90)) < floor + C.SPEECH_ABOVE_FLOOR_DB:
                continue
        seen.add(norm)
        out.append(s)
    return out


def _from_film(s: dict, film: list[dict]) -> bool:
    words = s["text"].lower()
    for x in film:
        if x["t0"] - 15 <= s["t0"] <= x["t1"] + 15:
            if difflib.SequenceMatcher(None, words, x["text"].lower()).ratio() > 0.5 or (len(words) > 12 and words in x["text"].lower()):
                return True
    return False


# ---------------------------------------------------------------- 6 frames

SCREEN_PROMPT = """You see numbered frames from a film a study participant watched (public domain, 1930s).
For each frame, say in one short factual sentence what is on screen: who (by appearance or role; names only if shown in an
intertitle), where, what they are doing. Read intertitles and on-screen text exactly. No interpretation of feelings."""
FACE_PROMPT = """You see numbered webcam frames of a research participant watching a film, with their consent, for a study on
memory of emotional moments. For each frame, describe in a few words only what is visible: facial expression and posture
(e.g. "smiling, leaning forward", "hand over mouth", "neutral, looking at screen", "looking away"). Do not identify the
person, and do not guess feelings beyond what the face shows. If no face is visible, say "no face"."""
FRAMES_SCHEMA = {"type": "object", "additionalProperties": False, "required": ["frames"], "properties": {"frames": {
    "type": "array", "items": {"type": "object", "additionalProperties": False, "required": ["frame", "text"],
                               "properties": {"frame": {"type": "integer"}, "text": {"type": "string"}}}}}}


def describe_frames(films: list[dict], recs: dict, regions: dict, interim: Path, st: Status) -> dict:
    """{"screen": [{t, text}], "face": [{t, text}]} in unix seconds."""
    batches = []  # (what, cache file, key, [(unix t, jpg)])
    for what, kind, every in (("screen", "zoom", C.SCREEN_EVERY_S), ("face", "webcam", C.FACE_EVERY_S)):
        for r in recs[kind]:
            if not r["video"]:
                continue
            for f in films:
                if what == "screen" and f["masked"]:
                    continue  # the film's frames are not used for MovieNet films
                span = overlap(r, f["start_unix"], f["end_unix"])
                if not span:
                    continue
                crop = regions.get((r["name"], f["index"])) if what == "screen" else None
                d = interim / "frames" / what / f"{Path(r['name']).stem}_{f['index']}"
                key = _key(r["name"], r["duration_s"], r["start"], span, crop, every, C.VLM_MODEL, AI.FAKE)
                if _cached(d / "frames.json", key) is None:
                    shots = M.frames(r["path"], span[0], span[1] - span[0], every, d, C.FRAME_WIDTH, crop)
                    _store(d / "frames.json", key, [[r["start"] + t, p.name] for t, p in shots])
                shots = [(t, d / n) for t, n in _cached(d / "frames.json", key)]
                for i in range(0, len(shots), C.FRAMES_PER_CALL):
                    part = shots[i:i + C.FRAMES_PER_CALL]
                    batches.append((what, d / f"desc_{i:05d}.json", _key(key, i), part))
    done = [0]

    def run(b):
        what, cache, key, part = b
        got = _cached(cache, key)
        if got is None:
            user = "\n".join(f"Frame {k + 1}" for k in range(len(part)))
            ans, u = AI.ask_json(C.VLM_MODEL, SCREEN_PROMPT if what == "screen" else FACE_PROMPT, user, FRAMES_SCHEMA, "frames",
                                 images=[p for _, p in part], effort="low")
            st.usage(u)
            by = {x["frame"]: x["text"] for x in ans.get("frames", [])}
            got = _store(cache, key, [{"t": t, "text": by.get(k + 1, "")} for k, (t, _) in enumerate(part)])
        done[0] += 1
        st.step("frames", "running", f"{done[0]} of {len(batches)} batches of {C.FRAMES_PER_CALL} frames")
        return what, got

    out = {"screen": [], "face": []}
    with ThreadPoolExecutor(C.WORKERS) as ex:
        for what, got in ex.map(run, batches):
            out[what] += [x for x in got if x["text"]]
    for k in out:
        out[k].sort(key=lambda x: x["t"])
    return out


# ---------------------------------------------------------------- 7 events

EVENTS_PROMPT = """You prepare a study participant's memory of watching a film, for a study where they later reflect on emotional
moments: they draw how intense a moment felt, compare it with their heart rate, and talk it through.

You get the film in 30-second lines, "[m:ss]" from the start of the film, with whatever was recorded then:
SCREEN what was on screen | FILM the film's dialogue | YOU what the participant said | FACE their visible expression |
HR their heart rate (bpm, and the difference from their median during this film) | RATED their in-the-moment rating
(valence: 1 unpleasant to 5 pleasant; arousal: 1 calm to 5 excited).

Find the {lo} to {hi} moments of this film that were most emotional FOR THIS PARTICIPANT, judging from their ratings, heart rate,
face and words together with what happened in the film. Prefer moments where several of these agree. Each moment is one
continuous stretch of the film, {min_m} to {max_m} minutes long, covering the scene and the reaction to it; moments do not overlap.

For each, give:
- start, end: "m:ss" from the start of the film
- title: a short name for the scene, 2 to 5 words, as the participant might call it (e.g. "The storm at the lighthouse"); not the film's title
- summary: one or two factual sentences about what happened in the film then, so the participant recognises the moment. Never mention
  their ratings, heart rate, face or words, and never say how they felt.
- why: for the researchers, the evidence that the moment was emotional for this participant (ratings, heart rate, face, words).
Also film_summary: one or two factual sentences about the film's story as watched.
{masked}"""
MASKED_NOTE = """The film's picture was not recorded for this film (copyright), so there are no SCREEN lines: rely on the dialogue,
the researcher's notes and the participant's reactions. Where you cannot tell what was on screen, describe what was heard."""
EVENTS_SCHEMA = {"type": "object", "additionalProperties": False, "required": ["film_summary", "events"], "properties": {
    "film_summary": {"type": "string"},
    "events": {"type": "array", "items": {"type": "object", "additionalProperties": False,
                                          "required": ["start", "end", "title", "summary", "why"],
                                          "properties": {k: {"type": "string"} for k in ("start", "end", "title", "summary", "why")}}}}}


def film_lines(f: dict, sp: dict, fr: dict, signals: dict, labs: list[dict], scale: dict) -> list[str]:
    t0, t1 = f["start_unix"], f["end_unix"]
    hr = [(t, v) for t, v in signals.get("hr", {}).get("samples", []) if t0 <= t < t1]
    med = float(np.median([v for _, v in hr])) if hr else None
    lines = []
    for w in np.arange(t0, t1, C.WINDOW_S):
        w1 = w + C.WINDOW_S
        inside = lambda xs, key="t": [x for x in xs if w <= x[key] < w1]  # noqa: E731
        parts = []
        if s := inside(fr["screen"]):
            parts.append("SCREEN " + " / ".join(x["text"] for x in s)[:220])
        if s := inside(sp["film"], "t0"):
            parts.append("FILM " + " ".join(x["text"] for x in s)[:220])
        if s := inside(sp["you"], "t0"):
            parts.append("YOU " + " ".join(x["text"] for x in s)[:200])
        if s := inside(fr["face"]):
            parts.append("FACE " + " / ".join(x["text"] for x in s)[:120])
        h = [v for t, v in hr if w <= t < w1]
        if h:
            m = float(np.mean(h))
            parts.append(f"HR {m:.0f} ({m - med:+.0f})")
        if s := inside(labs):
            vals = []
            for k in ("valence", "arousal"):
                xs = [L.to_five(x[k], scale["min"], scale["max"]) for x in s if k in x]
                if xs:
                    vals.append(f"{k} {np.mean(xs):.1f}")
            if vals:
                parts.append("RATED " + ", ".join(vals))
        if parts:
            lines.append(f"[{mmss(w - t0)}] " + " | ".join(parts))
    return lines


def find_events(f: dict, lines: list[str], interim: Path, st: Status) -> dict:
    length = f["end_unix"] - f["start_unix"]
    head = [f"Film: {f['title']}" + (f" ({f['year']})" if f.get("year") else "") + f", {mmss(length)} long.",
            f"Researcher's notes: {f['notes']}" if f.get("notes") else ""]
    user = "\n".join([x for x in head if x] + ["", *lines]) if lines else "\n".join(x for x in head if x) + "\n\n(nothing was recorded during the film)"
    system = EVENTS_PROMPT.format(lo=C.EVENTS_PER_FILM[0], hi=C.EVENTS_PER_FILM[1], min_m=C.EVENT_MIN_S // 60, max_m=C.EVENT_MAX_S // 60,
                                  masked=MASKED_NOTE if f["masked"] else "")
    key = _key(system, user, C.LLM_MODEL, AI.FAKE)
    cache = interim / f"events_{f['index']}.json"
    got = _cached(cache, key)
    if got is None:
        ans, u = AI.ask_json(C.LLM_MODEL, system, user, EVENTS_SCHEMA, "events", effort="medium")
        st.usage(u)
        got = _store(cache, key, ans)
    return {"film_summary": got.get("film_summary", ""), "events": tidy_events(got.get("events", []), length)}


def tidy_events(events: list[dict], length: float) -> list[dict]:
    """Times in seconds from the film start, inside the film, in order, not overlapping, EVENT_MIN_S..EVENT_MAX_S long
    where the film allows; unreadable ones dropped."""
    out = []
    for e in events:
        a, b = parse_mmss(e.get("start")), parse_mmss(e.get("end"))
        if a is None or b is None:
            continue
        a, b = max(0.0, min(a, length)), max(0.0, min(b, length))
        if b > a:
            out.append({**e, "start_s": a, "end_s": b})
    out.sort(key=lambda e: e["start_s"])
    for i, e in enumerate(out):
        if e["end_s"] - e["start_s"] > C.EVENT_MAX_S:
            e["end_s"] = e["start_s"] + C.EVENT_MAX_S
        short = C.EVENT_MIN_S - (e["end_s"] - e["start_s"])
        if short > 0:  # widen evenly, within the film and the neighbours
            lo = out[i - 1]["end_s"] if i else 0.0
            hi = out[i + 1]["start_s"] if i + 1 < len(out) else length
            e["start_s"] = max(lo, e["start_s"] - short / 2)
            e["end_s"] = min(hi, e["start_s"] + C.EVENT_MIN_S)
            e["start_s"] = max(lo, e["end_s"] - C.EVENT_MIN_S)
        if i and e["start_s"] < out[i - 1]["end_s"]:
            e["start_s"] = out[i - 1]["end_s"]
    return [e for e in out if e["end_s"] - e["start_s"] >= 60]


# ---------------------------------------------------------------- 8 export

def export(pid: str, form: dict, films: list[dict], recs: dict, regions: dict, sp: dict, signals: dict, labs: list[dict],
           found: dict, st: Status) -> dict:
    date, tz = form["date"], int(form["tz_offset_min"])
    scale = form.get("label_scale") or {"min": 1, "max": 5}
    media_dir = C.EXPORT / "media" / pid / date
    shutil.rmtree(media_dir, ignore_errors=True)
    episodes = []
    for f in films:
        fid = f"{pid}-{date}-film{f['index']}"
        film = {"title": f["title"], "year": int(f["year"]) if str(f.get("year") or "").isdigit() else None,
                "source": "public-domain" if not f["masked"] else "movienet", "masked": f["masked"]}
        if f.get("movienet_id"):
            film["movienet_id"] = f["movienet_id"]
        res = found[f["index"]]
        episodes.append({"id": fid, "start": int(f["start_unix"]), "end": int(f["end_unix"]), "title": f["title"],
                         "summary": res["film_summary"] or f"Watched {f['title']}.", "summary_synthetic": True, "category": "leisure",
                         "source": "recorded", "source_label": "Recorded (study session)", "level": "container", "film": film,
                         "location": {"name": "Study room", "kind": "lab"}})
        for j, e in enumerate(res["events"], 1):
            s, t = f["start_unix"] + e["start_s"], f["start_unix"] + e["end_s"]
            ep = {"id": f"{fid}-e{j:02d}", "start": int(s), "end": int(t), "title": f"{e['title']} · {f['title']}",
                  "summary": e["summary"], "summary_synthetic": True, "category": "leisure", "source": "recorded",
                  "source_label": "Recorded (study session)", "level": "event", "parent": fid, "film": film,
                  "location": {"name": "Study room", "kind": "lab"}, "processing_note": e.get("why", "")}
            rated = [x for x in labs if s <= x["t"] < t]
            if rated and all(any(k in x for x in rated) for k in ("valence", "arousal")):
                ep["emotion_momentary"] = {k: round(float(np.mean([L.to_five(x[k], scale["min"], scale["max"]) for x in rated if k in x])), 2)
                                           for k in ("valence", "arousal")}
            said = [{"t": int(x["t0"]), "speaker": "You", "text": x["text"]} for x in sp["you"] if s <= x["t0"] < t]
            if said:
                ep["audio"] = {"src": None, "transcript": said}
            if not f["masked"]:
                kf = keyframes(pid, date, ep["id"], recs, regions, f, s, t)
                if kf:
                    ep["video"] = {"src": None, "keyframes": kf}
            episodes.append(ep)
    doc = {"date": date, "label": " and ".join(f["title"] for f in films), "participant_id": pid, "tz_offset_min": tz,
           "day_start": int(local_unix(date, "00:00", tz)),
           "episodes": sorted(episodes, key=lambda e: (e["start"], e.get("level") != "container")), "signals": signals,
           "labels": [{"t": x["t"], **{k: L.to_five(x[k], scale["min"], scale["max"]) for k in ("valence", "arousal") if k in x}} for x in labs],
           "annotations": [], "processed_at": _now(),
           "processing": {"models": {"events": C.LLM_MODEL, "frames": C.VLM_MODEL, "speech": C.ASR_MODEL}, "fake": AI.FAKE,
                          "recordings": {k: [{"name": r["name"], "start": r["start"], "start_source": r["start_source"],
                                              "duration_s": r["duration_s"]} for r in v] for k, v in recs.items() if v}}}
    (C.EXPORT / "days" / pid).mkdir(parents=True, exist_ok=True)
    (C.EXPORT / "days" / pid / f"{date}.json").write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    update_manifest(pid, tz)
    return doc


def keyframes(pid: str, date: str, eid: str, recs: dict, regions: dict, f: dict, s: float, t: float) -> list[dict]:
    out = []
    for k in range(C.KEYFRAMES_PER_EVENT):
        u = s + (t - s) * (k + 0.5) / C.KEYFRAMES_PER_EVENT
        r = next((r for r in recs["zoom"] if r["video"] and r["start"] <= u < r["start"] + r["duration_s"]), None)
        if not r:
            continue
        rel = f"media/{pid}/{date}/{eid}_{k}.jpg"
        if M.frame_at(r["path"], u - r["start"], C.EXPORT / rel, C.KEYFRAME_WIDTH, regions.get((r["name"], f["index"]))):
            out.append({"t": int(u), "src": rel, "caption": None})
    return out


def update_manifest(pid: str, tz: int) -> None:
    mf = C.EXPORT / "manifest.json"
    m = json.loads(mf.read_text(encoding="utf-8")) if mf.exists() else {
        "id": "pilot", "name": "Pilot (movie-watching days)", "short_name": "Pilot",
        "description": "The pilot participants' own study days: two films a day, the Zoom and webcam recordings, Galaxy Watch "
                       "signals and in-the-moment emotion labels, processed into film events (tools/process_pilot_day.py).",
        "synthetic": False, "signals_simulated": False, "dates_nominal": False,
        "devices": [{"kind": "watch", "model": "Samsung Galaxy Watch", "streams": ["hr", "accel"]}],
        "device_label": "Galaxy Watch", "signals": ["hr", "motion"], "participants": [],
        "generator": "memory-palace/pilot (tools/process_pilot_day.py)"}
    m["reflect"] = C.REFLECT
    m["tz_offset_min"] = tz
    parts = {p["id"]: p for p in m.get("participants", [])}
    days = []
    for f in sorted((C.EXPORT / "days" / pid).glob("*.json")):
        d = json.loads(f.read_text(encoding="utf-8"))
        days.append({"date": d["date"], "label": d.get("label"), "episodes": sum(e.get("level") == "event" for e in d["episodes"]),
                     "has_physio": "hr" in d.get("signals", {})})
    parts[pid] = {"id": pid, "name": pid, "has_physio": any(d["has_physio"] for d in days), "physio_simulated": False, "days": days}
    m["participants"] = sorted(parts.values(), key=lambda p: p["id"])
    mf.parent.mkdir(parents=True, exist_ok=True)
    mf.write_text(json.dumps(m, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")


# ---------------------------------------------------------------- run

def run(pid: str, date: str) -> int:
    dirs = C.day_dirs(pid, date)
    raw, interim = dirs["raw"], dirs["interim"]
    interim.mkdir(parents=True, exist_ok=True)
    st = Status(interim / "status.json")
    t_start = time.time()
    try:
        form = json.loads((raw / "day.json").read_text(encoding="utf-8"))
        st.step("check")
        films, recs = check(form, raw, interim, st)
        st.step("check", "done", f"{n_(len(films), 'film')}; {n_(len(recs['zoom']), 'Zoom recording')}, {n_(len(recs['webcam']), 'webcam recording')}")
        tz = int(form["tz_offset_min"])

        st.step("watch")
        signals = watch_signals(raw, date, tz, st)
        n_hr = len(signals.get("hr", {}).get("samples", []))
        if 0 < n_hr * C.SIGNAL_BIN_S < 30 * 60:
            st.warn("Less than 30 min of heart rate on this day: the app needs at least 30 min to know the participant's usual "
                    "level, so it cannot compare their sketch with their body and they cannot reflect on this day")
        st.step("watch", "done", f"{n_hr * C.SIGNAL_BIN_S // 60} min of heart rate" if n_hr else "no heart rate")

        st.step("labels")
        files = sorted(p for p in (raw / "labels").glob("*") if p.suffix.lower() in (".csv", ".json", ".tsv", ".txt")) if (raw / "labels").exists() else []
        labs, problems = L.read(files, date, tz, [f["start_unix"] for f in films])
        for p in problems:
            st.warn(f"labels: {p}")
        if not files:
            st.warn("No emotion label file uploaded")
        st.step("labels", "done", n_(len(labs), "label"))

        st.step("screen")
        regions = screen(films, recs, interim, st)
        n_masked = sum(1 for f in films if f["masked"])
        st.step("screen", "done" if recs["zoom"] else "skipped",
                f"film found on screen for {n_(len(regions), 'film')}; {n_(n_masked, 'film')} masked" if recs["zoom"] else "no Zoom recording")

        st.step("speech")
        sp = speech(films, recs, interim, st)
        st.step("speech", "done", f"{n_(len(sp['you']), 'line')} from the participant, {len(sp['film'])} from the film"
                + (f" ({n_(sp['removed_as_film'], 'webcam line')} turned out to be the film's sound)" if sp["removed_as_film"] else ""))

        st.step("frames")
        fr = describe_frames(films, recs, regions, interim, st)
        st.step("frames", "done", f"{len(fr['screen'])} screen and {len(fr['face'])} face descriptions")

        st.step("events")
        scale = form.get("label_scale") or {"min": 1, "max": 5}
        found = {}
        for f in films:
            st.step("events", "running", f"film {f['index']}: {f['title']}")
            found[f["index"]] = find_events(f, film_lines(f, sp, fr, signals, labs, scale), interim, st)
        st.step("events", "done", ", ".join(f"{n_(len(found[f['index']]['events']), 'event')} in {f['title']}" for f in films))

        st.step("export")
        doc = export(pid, form, films, recs, regions, sp, signals, labs, found, st)
        st.step("export", "done", f"data/datasets/pilot/days/{pid}/{date}.json")
        st.doc["result"] = {"events": sum(e.get("level") == "event" for e in doc["episodes"]), "has_hr": "hr" in doc["signals"],
                            "dataset": "pilot", "seconds": round(time.time() - t_start)}
        st.doc["state"] = "done"
    except Exception as e:  # noqa: BLE001  (reported on the researcher page)
        traceback.print_exc()
        st.doc["state"], st.doc["error"] = "failed", f"{type(e).__name__}: {e}" if not isinstance(e, (ValueError, RuntimeError)) else str(e)
        for s in st.doc["steps"]:
            if s["state"] == "running":
                s["state"] = "failed"
    except SystemExit as e:
        st.doc["state"], st.doc["error"] = "failed", str(e)
    st.doc["finished_at"] = _now()
    st.write()
    return 0 if st.doc["state"] == "done" else 1
