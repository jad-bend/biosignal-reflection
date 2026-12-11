"""Process one participant's study day (the films they watched) into the pilot dataset.

    python tools/process_pilot_day.py --pid P01 --date 2026-12-11

Reads what the researcher uploaded (config.py) and goes through these steps, writing progress to
interim/<pid>/<date>/status.json (the researcher page shows it). Each step's output is cached there, so a re-run
only redoes what changed (new files, other times, other models).

  1 check    each film's viewing export (pilot/viewing.py: when it played, paused and skipped, the ratings, Biosignal
             Live's recording) and the recordings; when each recording started (Zoom: Biosignal Live's sync flashes,
             or Zoom's timestamp in the corner) and where Zoom put the participant's video next to the shared screen
  2 watch    heart rate and movement from Biosignal Live (Galaxy Watch)
  3 labels   the ratings given while watching, on the app's 1-5
  4 screen   where the film plays in the Zoom recording; MovieNet films are masked in a copy of it; the participant's
             video cut out of it as its own file
  5 speech   speech-to-text (OpenAI): the participant, the film's sound, or both mixed (as set per recording)
  6 frames   descriptions (OpenAI): what is on screen (public-domain films only) and the participant's face (a webcam
             recording, or else their video in the Zoom recording)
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
from . import media as M
from . import openai_api as AI
from . import viewing as V
from . import watch as W

STEPS = [("check", "Read the viewings and recordings"), ("watch", "Heart rate and movement"), ("labels", "Ratings while watching"),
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


def _cached_call(path: Path, key: str, make):
    """A cached value (which may be None), made by make() when missing or stale."""
    if path.exists():
        d = json.loads(path.read_text(encoding="utf-8"))
        if d.get("key") == key:
            return d["value"]
    return _store(path, key, make())


def n_(k: int, word: str) -> str:
    """3 lines, 1 line"""
    return f"{k} {word}" if k == 1 else f"{k} {word}s"


def to_five(x: float, lo: float, hi: float) -> float:
    """A rating on the scale [lo, hi] mapped onto the app's 1-5."""
    if hi <= lo:
        return x
    return round(1 + 4 * (min(max(x, lo), hi) - lo) / (hi - lo), 2)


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


def read_viewings(form: dict, pid: str, raw: Path, interim: Path, st: Status) -> list[dict]:
    """One film per viewing export: films [{index, title, ..., start_unix, end_unix, masked, viewing}]. The export
    says when the film played (first play to stop), where, the ratings and the heart rate; the form adds what only
    the researcher knows (the kind of film, its year, notes) and may correct the title."""
    films = []
    for i, f in enumerate(form.get("films", []), 1):
        zips = sorted((raw / f"viewing{i}").glob("*.zip")) if (raw / f"viewing{i}").exists() else []
        if not zips:
            raise ValueError(f"Film {i}: no viewing export (.zip) uploaded")
        z = zips[-1]
        stat = z.stat()
        key = _key(z.name, stat.st_size, int(stat.st_mtime))
        dest = interim / "viewings" / str(i)
        folder = _cached(dest.with_suffix(".json"), key)
        if folder is None or not Path(folder).exists():
            shutil.rmtree(dest, ignore_errors=True)
            folder = _store(dest.with_suffix(".json"), key, str(V.extract(z, dest)))
        v = V.load(Path(folder))
        for p in v["problems"]:
            st.warn(f"Film {i} ({z.name}): {p}")
        if v["start"] is None or v["end"] is None or v["end"] <= v["start"]:
            raise ValueError(f"Film {i} ({z.name}): the export has no play and stop times")
        if v["pid"] and v["pid"].lower() != pid.lower():
            st.warn(f"Film {i} ({z.name}) was recorded for participant {v['pid']}, not {pid}")
        films.append({**f, "title": (f.get("title") or "").strip() or v["title"] or f"Film {i}", "index": i,
                      "start_unix": v["start"], "end_unix": v["end"], "masked": f.get("source") != "public-domain", "viewing": v})
    if not films:
        raise ValueError("No films entered")
    return films


def check(form: dict, films: list[dict], raw: Path, interim: Path, st: Status) -> dict:
    """recordings {kind: [{name, path, start, start_source, duration_s, tile, ...}]}. A Zoom recording's start comes
    from Biosignal Live's sync flashes seen in it, or else from Zoom's timestamp in its corner; a Zoom sound-only file
    (m4a, mp3) has its video's start; otherwise the start entered on the upload page, the file name, or the file's
    creation time. tile is where Zoom put the participant's video next to the shared screen, if it did."""
    date, tz = form["date"], int(form["tz_offset_min"])
    known = sorted(x["t"] for f in films for x in f["viewing"]["flashes"])
    recs: dict[str, list[dict]] = {k: [] for k in C.KINDS}
    overrides = form.get("recordings") or {}
    for kind in C.KINDS:
        for p in sorted((raw / kind).glob("*")) if (raw / kind).exists() else []:
            if p.suffix.lower() not in M.VIDEO_EXT | M.AUDIO_EXT or p.name.endswith(".part"):
                continue
            stat = p.stat()
            key = _key(p.name, stat.st_size, int(stat.st_mtime))
            info = _cached(interim / "probe" / f"{kind}_{p.name}.json", key) or _store(interim / "probe" / f"{kind}_{p.name}.json", key, M.probe(p))
            o = overrides.get(f"{kind}/{p.name}") or {}
            # Zoom records the voices in the call, and the film's sound only if "Share sound" was on
            recs[kind].append({"name": p.name, "path": p, "key": key, "sound": o.get("sound") or "participant",
                               "given": o.get("start"), "start": None, "start_source": None, "tile": None, **info})
    # videos first, so a sound-only Zoom file can take its video's start
    for kind in C.KINDS:
        for r in sorted(recs[kind], key=lambda r: not r["video"]):
            zoom_video = kind == "zoom" and bool(r["video"])
            if zoom_video:
                r["tile"] = _cached_call(interim / "probe" / f"tile_{r['name']}.json", _key(r["key"], "tile-1"),
                                         lambda: M.zoom_tile(r["path"], r["video"], r["duration_s"]))
            stamp = stamp_start(r, date, tz, interim, st) if zoom_video and not r["given"] else None
            guess = stamp or M.start_from_name(r["name"], tz) or r["created_unix"]
            twin = next((v for v in recs[kind] if v["video"] and v["start"] is not None and abs(v["duration_s"] - r["duration_s"]) < 3), None)
            if r["given"]:
                r["start"], r["start_source"] = local_unix(date, r["given"], tz), "entered on the upload page"
            elif zoom_video and known and (m := flash_start(r, known, guess, interim, st)):
                r["start"], r["start_source"] = m[0], f"Biosignal Live's sync flash{'es' if m[1] > 1 else ''} ({m[1]} of {len(known)} found)"
                if stamp is not None and abs(stamp - m[0]) > 2:
                    st.warn(f"zoom/{r['name']}: Zoom's timestamp says it started {stamp - m[0]:+.0f} s from where the sync flashes put it "
                            f"(the recording computer's clock is off, or in another time zone); the flashes are used")
            elif stamp is not None:
                r["start"], r["start_source"] = stamp, "Zoom's timestamp in the recording (to within 1 s)"
            elif not r["video"] and twin:
                r["start"], r["start_source"] = twin["start"], f"same length as {twin['name']}"
            elif guess:
                r["start"], r["start_source"] = guess, "file name" if M.start_from_name(r["name"], tz) else "file's creation time"
            else:
                r["start"], r["start_source"] = films[0]["start_unix"], "assumed: film 1's start (enter it on the upload page if wrong)"
                st.warn(f"{kind}/{r['name']}: start time unknown, so assumed to be film 1's start. Enter it on the upload page and reprocess.")
            if zoom_video and known and not r["start_source"].startswith(("Biosignal", "Zoom's", "entered")):
                st.warn(f"zoom/{r['name']}: Biosignal Live's sync flash was not found in it (was its window on the shared screen?), "
                        f"so its start comes from the {r['start_source']}: check it")
            end = r["start"] + r["duration_s"]
            if not any(r["start"] < f["end_unix"] and end > f["start_unix"] for f in films):
                st.warn(f"{kind}/{r['name']} ({_clock(r['start'], tz)}–{_clock(end, tz)}, start from {r['start_source']}) does not overlap any film: check its start time"
                        + (" (Zoom's timestamp is in the recording computer's time zone)" if r["start_source"].startswith("Zoom's") else ""))
    # a Zoom video and its sound-only file hold the same sound: transcribe it once, from the sound-only file
    for r in recs["zoom"]:
        r["transcribe"] = r["audio"] and not (r["video"] and any(not a["video"] and a["start_source"] == f"same length as {r['name']}" for a in recs["zoom"]))
    for r in recs["webcam"]:
        r["transcribe"] = r["audio"]
    if not recs["zoom"]:
        st.warn("No Zoom recording: events rely on the ratings, the heart rate and the films' titles only")
    if not any(r["sound"] == "participant" for k in C.KINDS for r in recs[k]):
        st.warn("No recording of the participant's own voice (a webcam recording, or a Zoom file marked as the participant only): "
                "speech is kept for finding events, but none is shown to them as their own words")
    return recs


def stamp_start(r: dict, date: str, tz: int, interim: Path, st: Status) -> float | None:
    """The recording's start from Zoom's timestamp in its corner, read near its start and near its end (both must
    agree). The stamp turns on whole seconds of the file, so it is the start rounded down to the second: half a second
    is added."""
    def read():
        st.step("check", "running", f"reading Zoom's timestamp in {r['name']}")
        reads = []
        for t0 in sorted({1.0, max(1.0, r["duration_s"] - 18)}):
            reads += M.read_stamp(r["path"], r["video"], t0, min(16.0, r["duration_s"] - t0 - 0.5), int(date[:4]))
        return [[t, v] for t, v in reads]
    reads = _cached_call(interim / "probe" / f"stamp_{r['name']}.json", _key(r["key"], "stamp-1"), read)
    if not reads:
        return None
    starts = [local_unix(v[:10], v[11:], tz) - t for t, v in reads]
    mid = float(np.median(starts))
    if sum(abs(x - mid) < 1.5 for x in starts) < len(starts) * 0.8:
        st.warn(f"zoom/{r['name']}: Zoom's timestamp did not read the same through the recording, so it was not used")
        return None
    whole = all(abs(t - round(t)) < 0.05 for t, _ in reads)
    return round(mid + (0.5 if whole else 0.0), 3)


def flash_start(r: dict, known: list[float], guess: float | None, interim: Path, st: Status) -> tuple[float, int] | None:
    """The recording's start from the sync flashes in it, scanning 10 min at a time until all of them line up."""
    cache = interim / "probe" / f"flashes_{r['name']}.json"
    key = _key(r["key"], known, "flashes-1")
    seen = _cached(cache, key)
    if seen is None:
        seen, total = [], r["duration_s"]
        for a in np.arange(0, total, 600):
            st.step("check", "running", f"looking for Biosignal Live's sync flashes in {r['name']}: {int(a // 60)} of {int(total // 60)} min")
            for t in M.find_flashes(r["path"], max(0.0, float(a) - 1), float(min(602, total - a + 1))):
                if all(abs(t - s) > 0.5 for s in seen):
                    seen.append(t)
            m = M.match_flashes(seen, known)
            if m and m[1] >= len(known):
                break
        seen = _store(cache, key, sorted(seen))
    return M.match_flashes(seen, known, guess)


def _clock(t: float, tz: int) -> str:
    return (datetime.fromtimestamp(t, timezone.utc) + timedelta(minutes=tz)).strftime("%H:%M:%S")


def overlap(rec: dict, t0: float, t1: float) -> tuple[float, float] | None:
    """The part of [t0, t1) (unix) inside a recording, as seconds into the file."""
    a, b = max(t0, rec["start"]), min(t1, rec["start"] + rec["duration_s"])
    return (a - rec["start"], b - rec["start"]) if b - a > 1 else None


# ---------------------------------------------------------------- 2 watch

def watch_signals(films: list[dict], raw: Path, date: str, tz: int, st: Status) -> dict:
    """Heart rate and movement in 10 s bins over the day, from the viewings' Biosignal Live recordings (and the watch
    logger's files, if uploaded)."""
    dirs = [Path(d) for f in films for d in f["viewing"]["recordings"]] + ([raw / "watch"] if (raw / "watch").exists() else [])
    series = W.load_many(dirs)
    if "hr" not in series:
        st.warn("No heart rate found (Biosignal Live's hr.csv in the viewing exports): the reflection needs it to compare the sketch with the body")
    if any(f["end_unix"] > local_unix(date, "00:00", tz) + 86400 for f in films):
        st.warn("A film ran past midnight: the part after midnight is not in this day's heart rate")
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
    """{(recording name, film index): [x, y, w, h]} where the film plays; masked copies for MovieNet films, and the
    participant's thumbnail cut out of each Zoom recording that has one, as its own video."""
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
    for r in recs["zoom"]:
        if not r.get("tile"):
            continue
        out = interim / "participant" / f"{Path(r['name']).stem}_participant.mp4"
        key = _key(r["key"], r["tile"])
        if _cached(out.with_suffix(".json"), key) is None or not out.exists():
            st.step("screen", "running", f"cutting the participant's video out of {r['name']}")
            M.crop_video(r["path"], out, r["tile"])
            _store(out.with_suffix(".json"), key, {"tile": r["tile"]})
    return regions


# ---------------------------------------------------------------- 5 speech

def speech(films: list[dict], recs: dict, interim: Path, st: Status) -> dict:
    """{"you": [{t0, t1, text}], "film": [...], "heard": [...]} in unix seconds, by what each recording's sound holds
    (set on the upload page): the participant only (a webcam), the film only, or both mixed (a Zoom recording of the
    shared screen and everyone's microphones). A participant line that matches the film's sound at the same moment is
    the speakers, not them; a mixed line that matches it is the film."""
    jobs = []
    for kind in C.KINDS:
        for r in recs[kind]:
            if not r["transcribe"]:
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
        return r["sound"], [{"t0": r["start"] + a + s["t0"], "t1": r["start"] + a + s["t1"], "text": s["text"]} for s in segs]

    with ThreadPoolExecutor(C.WORKERS) as ex:
        results = list(ex.map(run, jobs))
    by = {k: sorted((s for snd, segs in results if snd == k for s in segs), key=lambda s: s["t0"]) for k in ("participant", "film", "mixed")}
    film = by["film"]
    you = [s for s in by["participant"] if not _from_film(s, film)]
    heard = [s for s in by["mixed"] if not _from_film(s, film + you)]  # already counted as the film or the participant
    if by["participant"] and not film:
        st.warn("No recording of the film's sound alone to compare with: the participant's lines may include the film's dialogue")
    return {"you": you, "film": film, "heard": heard, "removed_as_film": len(by["participant"]) - len(you)}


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


def name_box(tile: list[int]) -> list[int]:
    """Where Zoom writes the person's name in their thumbnail (bottom left), in the thumbnail's pixels."""
    w, h = tile[2], tile[3]
    return [0, int(h * 0.82), w // 2, h - int(h * 0.82)]


def describe_frames(films: list[dict], recs: dict, regions: dict, interim: Path, st: Status) -> dict:
    """{"screen": [{t, text}], "face": [{t, text}]} in unix seconds."""
    batches = []  # (what, cache file, key, [(unix t, jpg)])
    # faces from a webcam recording, or else from the thumbnail Zoom put next to the shared screen
    # (with the name Zoom writes in the thumbnail's bottom left corner blacked out; the mouth is just above it)
    faces = [(r, None, None) for r in recs["webcam"] if r["video"]] or         [(r, r["tile"], name_box(r["tile"])) for r in recs["zoom"] if r.get("tile")]
    for what, sources, every in (("screen", [(r, None, None) for r in recs["zoom"] if r["video"]], C.SCREEN_EVERY_S),
                                 ("face", faces, C.FACE_EVERY_S)):
        for r, tile, hide in sources:
            for f in films:
                if what == "screen" and f["masked"]:
                    continue  # the film's frames are not used for MovieNet films
                span = overlap(r, f["start_unix"], f["end_unix"])
                if not span:
                    continue
                crop = regions.get((r["name"], f["index"])) if what == "screen" else tile
                d = interim / "frames" / what / f"{Path(r['name']).stem}_{f['index']}"
                key = _key(r["name"], r["duration_s"], r["start"], span, crop, hide, every, C.VLM_MODEL, AI.FAKE)
                if _cached(d / "frames.json", key) is None:
                    shots = M.frames(r["path"], span[0], span[1] - span[0], every, d, C.FRAME_WIDTH, crop, hide)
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

You get the viewing in 30-second lines. Each starts with "[m:ss" from when they pressed play, then where the film was then
("film h:mm:ss"); the two differ when they paused or skipped. Then whatever was recorded in those 30 seconds:
PLAYER pauses, skips and resumes | SCREEN what was on screen | FILM the film's dialogue | YOU what the participant said |
HEARD speech in a recording that mixes the film and the participant | FACE their visible expression |
HR their heart rate (bpm, and the difference from their median during this film) | RATED their answer when asked how they felt |
MARKED a moment they marked themselves while watching, with how they felt (valence: 1 unpleasant to 5 pleasant;
arousal: 1 calm to 5 excited, for both).

Find the {lo} to {hi} moments of this viewing that were most emotional FOR THIS PARTICIPANT, judging from their ratings and
marks, heart rate, face and words together with what happened in the film. Prefer moments where several of these agree;
a MARKED moment matters most. Each moment is one continuous stretch, {min_m} to {max_m} minutes long, covering the scene and
the reaction to it; moments do not overlap. A viewing shorter than that is one moment.

For each, give:
- start, end: "m:ss" from when they pressed play (the first number of the lines)
- title: a short name for the scene, 2 to 5 words, as the participant might call it (e.g. "The storm at the lighthouse"); not the film's title
- summary: one or two factual sentences about what happened in the film then, so the participant recognises the moment. Never mention
  their ratings, heart rate, face or words, and never say how they felt.
- why: for the researchers, the evidence that the moment was emotional for this participant (ratings, marks, heart rate, face, words).
Also film_summary: one or two factual sentences about the film's story as watched.
{masked}"""
MASKED_NOTE = """The film's picture was not recorded for this film (copyright), so there are no SCREEN lines: rely on the dialogue,
the researcher's notes and the participant's reactions. Where you cannot tell what was on screen, describe what was heard."""
EVENTS_SCHEMA = {"type": "object", "additionalProperties": False, "required": ["film_summary", "events"], "properties": {
    "film_summary": {"type": "string"},
    "events": {"type": "array", "items": {"type": "object", "additionalProperties": False,
                                          "required": ["start", "end", "title", "summary", "why"],
                                          "properties": {k: {"type": "string"} for k in ("start", "end", "title", "summary", "why")}}}}}


def film_lines(f: dict, sp: dict, fr: dict, signals: dict, labs: list[dict]) -> list[str]:
    """The viewing in WINDOW_S lines of wall-clock time, each with where the film was."""
    t0, t1 = f["start_unix"], f["end_unix"]
    clock = f["viewing"]["clock"]
    hr = [(t, v) for t, v in signals.get("hr", {}).get("samples", []) if t0 <= t < t1]
    med = float(np.median([v for _, v in hr])) if hr else None
    lines = []
    for w in np.arange(t0, t1, C.WINDOW_S):
        w1 = w + C.WINDOW_S
        inside = lambda xs, key="t": [x for x in xs if w <= x[key] < w1]  # noqa: E731
        parts = []
        if s := inside(f["viewing"]["events"]):
            parts.append("PLAYER " + ", ".join(_player(e) for e in s))
        if s := inside(fr["screen"]):
            parts.append("SCREEN " + " / ".join(x["text"] for x in s)[:220])
        if s := inside(sp["film"], "t0"):
            parts.append("FILM " + " ".join(x["text"] for x in s)[:220])
        if s := inside(sp["you"], "t0"):
            parts.append("YOU " + " ".join(x["text"] for x in s)[:200])
        if s := inside(sp.get("heard", []), "t0"):
            parts.append("HEARD " + " ".join(x["text"] for x in s)[:220])
        if s := inside(fr["face"]):
            parts.append("FACE " + " / ".join(x["text"] for x in s)[:120])
        h = [v for t, v in hr if w <= t < w1]
        if h:
            m = float(np.mean(h))
            parts.append(f"HR {m:.0f} ({m - med:+.0f})")
        for kind, src in (("RATED", "asked"), ("MARKED", "mark")):
            if s := [x for x in inside(labs) if (x["source"] == "mark") == (src == "mark")]:  # each on its own: never averaged
                parts.append(f"{kind} " + "; ".join(f"valence {x['valence']:.1f}, arousal {x['arousal']:.1f}" for x in s))
        if parts:
            pos, playing = V.film_position(clock, w)
            where = f" | film {hmmss(pos)}{'' if playing else ' (paused)'}" if pos is not None else ""
            lines.append(f"[{mmss(w - t0)}{where}] " + " | ".join(parts))
    return lines


def _player(e: dict) -> str:
    if e["type"] == "seek":
        return f"skipped to {hmmss(e['film_s'])}" if e.get("film_s") is not None else "skipped"
    return {"play": "resumed", "pause": "paused", "stop": "stopped"}.get(e["type"], e["type"])


def hmmss(s: float | None) -> str:
    s = max(0, int(round(s or 0)))
    return f"{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}"


def find_events(f: dict, lines: list[str], interim: Path, st: Status) -> dict:
    length = f["end_unix"] - f["start_unix"]
    v = f["viewing"]
    head = [f"Film: {f['title']}" + (f" ({f['year']})" if f.get("year") else "") + (f", watched on {v['host']}" if v.get("host") else "")
            + f"; the viewing lasted {mmss(length)}" + (f" of a {mmss(v['duration_s'])} film" if v.get("duration_s") else "") + ".",
            f"Researcher's notes: {f['notes']}" if f.get("notes") else ""]
    head = [x for x in head if x]
    user = "\n".join([*head, "", *lines] if lines else [*head, "", "(nothing was recorded during the film)"])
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
    media_dir = C.EXPORT / "media" / pid / date
    shutil.rmtree(media_dir, ignore_errors=True)
    episodes = []
    for f in films:
        v = f["viewing"]
        fid = f"{pid}-{date}-film{f['index']}"
        film = {"title": f["title"], "year": int(f["year"]) if str(f.get("year") or "").isdigit() else None,
                "source": "public-domain" if not f["masked"] else "movienet", "masked": f["masked"]}
        for k, val in (("movienet_id", f.get("movienet_id")), ("host", v.get("host")), ("duration_s", v.get("duration_s")), ("viewing_id", v.get("viewing_id"))):
            if val:
                film[k] = val
        res = found[f["index"]]
        episodes.append({"id": fid, "start": int(f["start_unix"]), "end": int(f["end_unix"]), "title": f["title"],
                         "summary": res["film_summary"] or f"Watched {f['title']}.", "summary_synthetic": True, "category": "leisure",
                         "source": "recorded", "source_label": "Recorded (study session)", "level": "container", "film": film,
                         "location": {"name": "Study session", "kind": "lab"}})
        for j, e in enumerate(res["events"], 1):
            s, t = f["start_unix"] + e["start_s"], f["start_unix"] + e["end_s"]
            ep = {"id": f"{fid}-e{j:02d}", "start": int(s), "end": int(t), "title": f"{e['title']} · {f['title']}",
                  "summary": e["summary"], "summary_synthetic": True, "category": "leisure", "source": "recorded",
                  "source_label": "Recorded (study session)", "level": "event", "parent": fid, "film": film,
                  "location": {"name": "Study session", "kind": "lab"}, "processing_note": e.get("why", "")}
            a_pos, b_pos = V.film_position(v["clock"], s)[0], V.film_position(v["clock"], t)[0]
            if a_pos is not None and b_pos is not None:
                ep["film_position"] = {"start_s": round(a_pos, 1), "end_s": round(b_pos, 1)}
            rated = [x for x in labs if s <= x["t"] < t]
            if rated:
                ep["emotion_momentary"] = {k: round(float(np.mean([x[k] for x in rated])), 2) for k in ("valence", "arousal")}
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
           "labels": [{"t": x["t"], "valence": x["valence"], "arousal": x["arousal"], "source": x["source"]} for x in labs],
           "annotations": [], "processed_at": _now(),
           "processing": {"models": {"events": C.LLM_MODEL, "frames": C.VLM_MODEL, "speech": C.ASR_MODEL}, "fake": AI.FAKE,
                          "viewings": [{"film": f["index"], "viewing_id": f["viewing"]["viewing_id"], "start": f["start_unix"], "end": f["end_unix"]} for f in films],
                          "recordings": {k: [{"name": r["name"], "start": r["start"], "start_source": r["start_source"], "sound": r["sound"],
                                              "duration_s": r["duration_s"], **({"participant_tile": r["tile"]} if r.get("tile") else {})} for r in v] for k, v in recs.items() if v}}}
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
        "description": "The pilot participants' own study days: the films they watched (one viewing export each, with Biosignal "
                       "Live's heart rate and their ratings) and the Zoom recording, processed into film events (tools/process_pilot_day.py).",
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

def ratings(films: list[dict]) -> list[dict]:
    """Every rating given while watching, on the app's 1-5: {t, valence, arousal, source (mark: their own, asked, app), film}."""
    out = []
    for f in films:
        for x in f["viewing"]["ratings"]:
            if f["start_unix"] - C.MARGIN_S <= x["t"] <= f["end_unix"] + C.MARGIN_S:
                out.append({"t": x["t"], "valence": to_five(x["valence"], 1, x["scale"]), "arousal": to_five(x["arousal"], 1, x["scale"]),
                            "source": x["source"], "film": f["index"]})
    return sorted(out, key=lambda x: x["t"])


def run(pid: str, date: str) -> int:
    dirs = C.day_dirs(pid, date)
    raw, interim = dirs["raw"], dirs["interim"]
    interim.mkdir(parents=True, exist_ok=True)
    st = Status(interim / "status.json")
    t_start = time.time()
    try:
        form = json.loads((raw / "day.json").read_text(encoding="utf-8"))
        st.step("check")
        films = read_viewings(form, pid, raw, interim, st)
        tz = next((f["viewing"]["tz_offset_min"] for f in films if f["viewing"]["tz_offset_min"] is not None), None)
        if tz is not None and tz != int(form["tz_offset_min"]):
            st.warn(f"The viewing exports were recorded at UTC{tz / 60:+g}, not the upload page's UTC{int(form['tz_offset_min']) / 60:+g}: using the exports'")
            form["tz_offset_min"] = tz
        tz = int(form["tz_offset_min"])
        for f in films:
            day = (datetime.fromtimestamp(f["start_unix"], timezone.utc) + timedelta(minutes=tz)).strftime("%Y-%m-%d")
            if day != date:
                st.warn(f"Film {f['index']} was watched on {day}, not on this study day ({date})")
        recs = check(form, films, raw, interim, st)
        st.step("check", "done", f"{n_(len(films), 'film')} (" + "; ".join(f"{f['title']}, {_clock(f['start_unix'], tz)}–{_clock(f['end_unix'], tz)}" for f in films)
                + f"); {n_(len(recs['zoom']), 'Zoom file')}, {n_(len(recs['webcam']), 'webcam file')}")

        st.step("watch")
        signals = watch_signals(films, raw, date, tz, st)
        n_hr = len(signals.get("hr", {}).get("samples", []))
        if 0 < n_hr * C.SIGNAL_BIN_S < 30 * 60:
            st.warn("Less than 30 min of heart rate on this day: the app needs at least 30 min to know the participant's usual "
                    "level, so it cannot compare their sketch with their body and they cannot reflect on this day")
        st.step("watch", "done", f"{n_hr * C.SIGNAL_BIN_S // 60} min of heart rate" if n_hr else "no heart rate")

        st.step("labels")
        labs = ratings(films)
        st.step("labels", "done", f"{n_(len(labs), 'rating')}, {sum(x['source'] == 'mark' for x in labs)} of them moments the participant marked")

        st.step("screen")
        regions = screen(films, recs, interim, st)
        n_masked = len({i for _, i in regions if films[i - 1]["masked"]})
        st.step("screen", "done" if recs["zoom"] else "skipped",
                f"film found on screen for {n_(len(regions), 'film')}; {n_(n_masked, 'film')} masked"
                + ("; the participant's video cut out of the Zoom recording" if any(r.get("tile") for r in recs["zoom"]) else "")
                if recs["zoom"] else "no Zoom recording")

        st.step("speech")
        sp = speech(films, recs, interim, st)
        st.step("speech", "done", f"{n_(len(sp['you']), 'line')} from the participant, {len(sp['film'])} from the film, {len(sp['heard'])} mixed"
                + (f" ({n_(sp['removed_as_film'], 'line')} turned out to be the film's sound)" if sp["removed_as_film"] else ""))

        st.step("frames")
        fr = describe_frames(films, recs, regions, interim, st)
        st.step("frames", "done", f"{len(fr['screen'])} screen and {len(fr['face'])} face descriptions")

        st.step("events")
        found = {}
        for f in films:
            st.step("events", "running", f"film {f['index']}: {f['title']}")
            found[f["index"]] = find_events(f, film_lines(f, sp, fr, signals, labs), interim, st)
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
