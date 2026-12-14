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
  4 body     arousal per minute from the PPG with the 7-class emotion model (pilot/emotion.py), and the ratings that
             disagree with the body (pilot/reactions.py); skipped without the model weights
  5 cut      Zoom's timestamp, the participant's thumbnail (name blacked out) and the sound cut out of each Zoom
             recording (pilot/zoom.py); nothing else of the shared screen is kept
  6 screen   public-domain films without their own video uploaded: where the film plays on the shared screen, for
             its frames and keyframes
  7 speech   speech-to-text (OpenAI): the participant, the film's sound, or both mixed (as set per recording), and a
             public-domain film's own sound; a copyrighted film's dialogue comes from MovieNet's subtitles instead
  8 frames   descriptions (OpenAI): what is on screen (public-domain films only: their own video, or else the shared
             screen) and the participant's face (a webcam recording, or else their video in the Zoom recording)
  9 events   the film's emotional events for this participant (OpenAI)
  10 export  the day file (with each event's reaction and film card), keyframes, manifest

A group call (a Zoom recording marked on the upload page with how many people watched together, and the participant's
name in Zoom): the call's transcript (pilot/transcript.py, Zoom's .txt or .vtt, uploaded as "transcript") says who said
what. The participant's lines are their words, the others' lines go to the moments as what the others said, and the
recording is not run through speech-to-text. Zoom's thumbnail shows whoever speaks, so the participant's face is
described only when they speak. Without a transcript the call's voices are kept as heard (no one's in particular) and
no face is described. A recording or transcript can come from another participant's upload of the same call
(form["shared"]), so one call recorded once serves everyone in it.

Heart rate only (only="body", "Redo heart rate" on the researcher page): steps 2 to 4 again with the current rules, and the
day file written again. The recordings' starts and the moments are kept from the last run, so reflections saved on those
moments still fit them, and nothing is sent to OpenAI (anything missing from the last run is an error: process in full).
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
from . import film as F
from . import media as M
from . import movienet as MN
from . import emotion as E
from . import personal as P
from . import openai_api as AI
from . import reactions as R
from . import transcript as T
from . import viewing as V
from . import watch as W
from . import zoom as Z

STEPS = [("check", "Read the viewings and recordings"), ("watch", "Heart rate and movement"), ("labels", "Ratings while watching"),
         ("body", "Arousal from the body (emotion model)"),
         ("cut", "Cut out Zoom's timestamp, face and voice"), ("screen", "Film frames (public-domain films only)"),
         ("speech", "Speech to text"), ("frames", "Describe frames"), ("events", "Find emotional events"), ("export", "Write the day")]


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


def local_date(t: float, tz_min: int) -> str:
    return (datetime.fromtimestamp(t, timezone.utc) + timedelta(minutes=tz_min)).strftime("%Y-%m-%d")


def anchor(films: list[dict], date: str, tz_min: int) -> int:
    """Where the upload's clock starts: the local midnight before its first film. The upload's date is only its name, so
    films from another day, and the part of a film after midnight, keep their times and heart rate."""
    first = min((f["start_unix"] for f in films), default=None)
    return int(local_unix(local_date(first, tz_min) if first is not None else date, "00:00", tz_min))


def typed_start(hhmm: str, base: float, films: list[dict], tz_min: int) -> float:
    """A start typed on the upload page (a clock time), on whichever day puts it nearest the films: a recording started
    at 00:10 belongs to the night after a film that began at 23:00."""
    t = local_unix(local_date(base, tz_min), hhmm, tz_min)
    if not films:
        return t
    mid = (min(f["start_unix"] for f in films) + max(f["end_unix"] for f in films)) / 2
    return min((t, t + 86400), key=lambda x: abs(x - mid))


def read_viewings(form: dict, pid: str, raw: Path, interim: Path, st: Status) -> list[dict]:
    """One film per viewing export: films [{index, title, ..., start_unix, end_unix, masked, viewing}]. The export
    says when the film played (first play to stop), where, the ratings and the heart rate; the form adds what only
    the researcher knows (the kind of film, its year, notes) and may correct the title."""
    films = []
    for i, f in enumerate(form.get("films", []), 1):
        d = raw / f"viewing{i}"
        zips = sorted(d.glob("*.zip")) if d.exists() else []
        if zips:  # the export as one .zip
            z = zips[-1]
            name = z.name
            stat = z.stat()
            key = _key(z.name, stat.st_size, int(stat.st_mtime))
            dest = interim / "viewings" / str(i)
            folder = _cached(dest.with_suffix(".json"), key)
            if folder is None or not Path(folder).exists():
                shutil.rmtree(dest, ignore_errors=True)
                folder = _store(dest.with_suffix(".json"), key, str(V.extract(z, dest)))
        elif d.exists() and any(d.rglob("watcher_log.json")):  # or its files one by one
            name, folder = "separate files", str(d)
        else:
            raise ValueError(f"Film {i}: no viewing export uploaded (the .zip, or at least its watcher_log.json)")
        v = V.load(Path(folder))
        for p in v["problems"]:
            st.warn(f"Film {i} ({name}): {p}")
        if v["start"] is None or v["end"] is None or v["end"] <= v["start"]:
            raise ValueError(f"Film {i} ({name}): the export has no play and stop times")
        if v["pid"] and v["pid"].lower() != pid.lower():
            st.warn(f"Film {i} ({name}) was recorded for participant {v['pid']}, not {pid}")
        V.write_streams(v, interim / "viewings" / f"{i}_streams")  # the export as data streams, for the researchers
        film = {**f, "title": (f.get("title") or "").strip() or v["title"] or f"Film {i}", "index": i,
                "start_unix": v["start"], "end_unix": v["end"], "masked": f.get("source") != "public-domain", "viewing": v}
        film_sources(film, (f.get("title") or "").strip(), raw, interim, st)
        films.append(film)
    if not films:
        raise ValueError("No films entered")
    return films


def film_sources(f: dict, entered_title: str, raw: Path, interim: Path, st: Status) -> None:
    """What processing knows about the film itself: f["segments"] (when which part of it played), and either
    f["film_file"] (a public-domain film's own video, uploaded) or f["movienet"] (a copyrighted film's MovieNet card,
    uploaded or found in the local MovieNet copy by its ID). f["offset_s"]: film file / MovieNet time = position + offset."""
    i, v = f["index"], f["viewing"]
    try:
        f["offset_s"] = float(f.get("offset_s") or 0)
    except (TypeError, ValueError):
        f["offset_s"] = 0.0
    f["segments"] = F.play_segments(v["clock"], f["start_unix"], f["end_unix"])
    f["film_file"] = f["movienet"] = None
    if not f["masked"]:
        d = raw / f"film{i}"
        vids = sorted((p for p in d.glob("*") if p.suffix.lower() in M.VIDEO_EXT), key=lambda p: p.stat().st_mtime) if d.exists() else []
        if not vids:
            st.warn(f"Film {i} is public domain but its video was not uploaded: its frames come from the shared screen in the Zoom recording")
            return
        p = vids[-1]
        stat = p.stat()
        key = _key(p.name, stat.st_size, int(stat.st_mtime))
        info = _cached_call(interim / "probe" / f"film{i}_{p.name}.json", key, lambda: M.probe(p))
        f["film_file"] = {"path": p, "name": p.name, "key": key, **info}
        if not info.get("video"):
            st.warn(f"Film {i}: {p.name} has no picture")
        if v.get("duration_s") and abs(info["duration_s"] - v["duration_s"]) > 120:
            st.warn(f"Film {i}: {p.name} runs {mmss(info['duration_s'])} but the film watched {mmss(v['duration_s'])}: "
                    "a different version? Set the time offset on the upload page if frames do not line up")
        return
    mid = (f.get("movienet_id") or "").strip()
    d = raw / f"movienet{i}"
    files = MN.gather([d], interim / "movienet" / str(i)) if d.exists() else {}
    source = "uploaded"
    if not files and mid:
        files, source = MN.find_local(C.MOVIENET_DIR, mid), f"local MovieNet copy ({C.MOVIENET_DIR})"
    if not files:
        st.warn(f"Film {i}: no MovieNet data" + (f" (none uploaded, and {mid} is not in {C.MOVIENET_DIR})" if mid else " (none uploaded, and no MovieNet ID)")
                + ": its events rely on the participant's reactions and the researcher's notes")
        return
    c = MN.card(files)
    for p in c["problems"]:
        st.warn(f"Film {i} (MovieNet): {p}")
    if mid and c["imdb_id"] and c["imdb_id"] != mid:
        st.warn(f"Film {i}: the MovieNet files are for {c['imdb_id']}, not the ID entered ({mid})")
    if c["runtime_min"] and v.get("duration_s") and abs(c["runtime_min"] * 60 - v["duration_s"]) > 180:
        st.warn(f"Film {i}: MovieNet's copy runs {c['runtime_min']} min but the one watched {round(v['duration_s'] / 60)} min: "
                "a different version? Set the time offset on the upload page if the story does not line up")
    f["movienet"], f["movienet_source"] = c, source
    f["movienet_id"] = mid or c["imdb_id"]
    if not entered_title and c["title"]:
        f["title"] = c["title"]
    if not f.get("year") and c["year"]:
        f["year"] = str(c["year"])


SHARED_FROM = re.compile(r"^[A-Za-z0-9_-]{1,64}/\d{4}-\d\d-\d\d$")


def files_of(form: dict, raw: Path, kind: str) -> list[Path]:
    """The upload's files of a kind, and those it uses from another upload (form["shared"]: the same call's recording
    or transcript, uploaded once under one participant)."""
    own = [p for p in sorted((raw / kind).glob("*")) if p.is_file() and not p.name.endswith(".part")] if (raw / kind).exists() else []
    for s in form.get("shared") or []:
        if s.get("kind") == kind and SHARED_FROM.match(str(s.get("from", ""))) and "/" not in str(s.get("name", "")) and "\\" not in str(s.get("name", "")):
            p = C.RAW / s["from"] / kind / s["name"]
            if p.is_file() and p.name not in {q.name for q in own}:
                own.append(p)
    return own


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
        for p in files_of(form, raw, kind):
            if p.suffix.lower() not in M.VIDEO_EXT | M.AUDIO_EXT:
                continue
            stat = p.stat()
            key = _key(p.name, stat.st_size, int(stat.st_mtime))
            info = _cached(interim / "probe" / f"{kind}_{p.name}.json", key) or _store(interim / "probe" / f"{kind}_{p.name}.json", key, M.probe(p))
            o = overrides.get(f"{kind}/{p.name}") or {}
            # Zoom records the voices in the call, and the film's sound only if "Share sound" was on
            group = int(o.get("group") or 0) if kind == "zoom" and str(o.get("group") or "").isdigit() else 0
            recs[kind].append({"name": p.name, "path": p, "key": key, "sound": o.get("sound") or "participant",
                               "given": o.get("start"), "start": None, "start_source": None, "tile": None, **info,
                               **({"group": group, "self_name": (o.get("self_name") or "").strip()} if group >= 2 else {}),
                               **({"shared_from": p.parent.parent.relative_to(C.RAW).as_posix()} if p.parent.parent != raw else {})})
    # videos first, so a sound-only Zoom file can take its video's start
    for kind in C.KINDS:
        for r in sorted(recs[kind], key=lambda r: not r["video"]):
            zoom_video = kind == "zoom" and bool(r["video"])
            if zoom_video:
                r["zoom"] = zoom_check(r, form.get("participant") or "", date, tz, interim, st)
                r["tile"] = r["zoom"].get("tile")
                for problem in r["zoom"].get("problems", []):
                    st.warn(f"zoom/{r['name']}: {problem}")
            stamp = r["zoom"]["start"] if zoom_video and not r["given"] else None
            guess = stamp or M.start_from_name(r["name"], tz) or r["created_unix"]
            twin = next((v for v in recs[kind] if v["video"] and v["start"] is not None and abs(v["duration_s"] - r["duration_s"]) < 3), None)
            if (kept := (form.get("_kept_starts") or {}).get(f"{kind}/{r['name']}")) is not None:  # heart rate only: as last run
                r["start"], r["start_source"] = kept["start"], kept["start_source"]
                if r["given"] and abs(typed_start(r["given"], form["day_start"], films, tz) - kept["start"]) > 60:
                    st.warn(f"{kind}/{r['name']}: its typed start now goes on the night of the films, not the upload's date. Its speech "
                            "and frames still follow the old start: use Save and process again to redo them")
            elif r["given"]:
                r["start"], r["start_source"] = typed_start(r["given"], form["day_start"], films, tz), "entered on the upload page"
            elif stamp is not None:
                r["start"], r["start_source"] = stamp, f"Zoom's timestamp ({r['zoom']['start_note']})"
            elif zoom_video and known and not r.get("group") and (m := flash_start(r, known, guess, interim, st)):
                # (a group call's shared screen shows the sharer's flashes, which need not be the participant's)
                r["start"], r["start_source"] = m[0], f"Biosignal Live's sync flash{'es' if m[1] > 1 else ''} ({m[1]} of {len(known)} found)"
            elif not r["video"] and twin:
                r["start"], r["start_source"] = twin["start"], f"same length as {twin['name']}"
            elif guess:
                r["start"], r["start_source"] = guess, "file name" if M.start_from_name(r["name"], tz) else "file's creation time"
            else:
                r["start"], r["start_source"] = films[0]["start_unix"], "assumed: film 1's start (enter it on the upload page if wrong)"
                st.warn(f"{kind}/{r['name']}: start time unknown, so assumed to be film 1's start. Enter it on the upload page and reprocess.")
            if zoom_video and not r["start_source"].startswith(("Biosignal", "Zoom's", "entered")):
                st.warn(f"zoom/{r['name']}: neither Zoom's timestamp nor Biosignal Live's sync flash was found in it, "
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
    if not any(r["sound"] == "participant" for k in C.KINDS for r in recs[k]) and not files_of(form, raw, "transcript"):
        st.warn("No recording of the participant's own voice (a webcam recording, or a Zoom file marked as the participant only): "
                "speech is kept for finding events, but none is shown to them as their own words")
    return recs


def group_call(form: dict, films: list[dict], recs: dict, raw: Path, st: Status) -> dict | None:
    """The call the films were watched in, from the Zoom recordings marked as a group call and the call's transcript:
    {people, self (the participant's name in Zoom), others (the other speakers' names), lines [{who, t0, t1, text}] in
    unix seconds, files}. None without either. Zoom recordings the transcript covers are not run through speech-to-text
    (the transcript says who spoke); a group recording without one is kept as the call's voices mixed."""
    zooms = [r for r in recs["zoom"] if r.get("group")]
    files = files_of(form, raw, "transcript")
    if not zooms and not files:
        return None
    pid = form.get("participant") or ""
    tz = int(form["tz_offset_min"])
    near = (min(f["start_unix"] for f in films), max(f["end_unix"] for f in films))
    rec = next((r for r in zooms if r["video"]), None) or next((r for r in recs["zoom"] if r["video"]), None)
    lines, used = [], []
    for p in files:
        try:
            got = T.parse(p)
        except (OSError, ValueError) as e:
            st.warn(f"transcript/{p.name}: could not be read ({e})")
            continue
        if not got["lines"]:
            st.warn(f"transcript/{p.name}: no lines found (Zoom's saved transcript .txt, or a .vtt, is expected)")
            continue
        if got["format"] == "vtt" and rec is None:
            st.warn(f"transcript/{p.name}: a .vtt counts from the recording's start, and there is no Zoom video to give it")
            continue
        lines += T.to_unix(got, form["day_start"], near, rec["start"] if rec else None)
        used.append(p.name)
    lines.sort(key=lambda x: x["t0"])
    names = [s["name"] for s in T.speakers(lines)]
    typed = next((r["self_name"] for r in zooms if r.get("self_name")), "")
    me = next((n for n in names if n.lower() == typed.lower()), None) if typed else T.guess_self(names, pid)
    if names and me is None:
        st.warn((f"No one in the transcript is called {typed!r}" if typed else f"Could not tell which speaker in the transcript is {pid}")
                + f" (speakers: {', '.join(names)}): enter the participant's name in Zoom on the upload page. Until then every line counts as someone else's")
    people = max([r["group"] for r in zooms] or [len(names)])
    if zooms and len(names) > people:
        st.warn(f"The transcript has {len(names)} speakers, but the call is marked as {people} people: check the number")
    if lines and not any(near[0] - C.MARGIN_S <= x["t0"] <= near[1] + C.MARGIN_S for x in lines):
        st.warn(f"The transcript ({_clock(lines[0]['t0'], tz)}–{_clock(lines[-1]['t0'], tz)}) is not during any film: check it is this call's")
    for r in recs["zoom"]:
        covered = lines and r["start"] is not None and lines[0]["t0"] < r["start"] + r["duration_s"] and lines[-1]["t0"] > r["start"]
        if covered:
            r["transcribe"] = False  # the transcript says who said what; speech-to-text of the call would mix everyone
        elif r.get("group"):
            r["sound"] = "mixed"
            st.warn(f"zoom/{r['name']} is a group call with no transcript of it: its voices are kept as heard, not as the participant's, "
                    "and no face is described (Zoom's thumbnail shows whoever speaks). Upload the call's transcript to tell them apart")
    return {"people": people, "self": me, "others": [n for n in names if n != me], "lines": lines, "files": used}


def zoom_check(r: dict, pid: str, date: str, tz: int, interim: Path, st: Status) -> dict:
    """pilot/zoom.py's check of a Zoom recording (its layout, Zoom's timestamp and the start), with the participant's
    layout file if there is one (config.LAYOUTS), cached."""
    lay = C.LAYOUTS / f"{pid}.json"
    lay_text = lay.read_text(encoding="utf-8") if pid and lay.exists() else ""
    key = _key(r["key"], date[:4], tz, lay_text, C.ZOOM, "zoom-check-1")

    def make():
        st.step("check", "running", f"finding Zoom's timestamp and the participant's video in {r['name']}")
        return Z.check(r["path"], interim / "zoom" / Path(r["name"]).stem, int(date[:4]), tz, lay if lay_text else None)
    return _cached_call(interim / "probe" / f"zoom_{r['name']}.json", key, make)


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

def watch_signals(films: list[dict], raw: Path, base: int, st: Status) -> dict:
    """Heart rate and movement in 10 s bins from the upload's clock start (anchor()) to the end of its last film, at least a
    day and at most two (a film past midnight keeps its heart rate), from the viewings' Biosignal Live recordings (and the
    watch logger's files, if uploaded)."""
    base = int(base)
    dirs = [Path(d) for f in films for d in f["viewing"]["recordings"]] + ([raw / "watch"] if (raw / "watch").exists() else [])
    series = W.load_many(dirs)
    if "hr" not in series:
        st.warn("No heart rate found (Biosignal Live's hr.csv in the viewing exports): the reflection needs it to compare the sketch with the body")
    last = max((f["end_unix"] for f in films), default=base) + C.MARGIN_S
    span = int(min(2 * 86400, max(86400, last - base)))
    if last - base > span:
        st.warn("The films in this upload span more than two days: upload them separately (only the first two days are used)")
    out = {}
    specs = {"hr": ("Heart rate", "bpm", "Galaxy Watch PPG", 1), "motion": ("Movement", "m/s²", "Galaxy Watch accelerometer", 3)}
    for sid, (label, unit, source, digits) in specs.items():
        if sid not in series:
            continue
        day = W.on_day(series[sid], base, span)
        smp = []
        for b in range(span // C.SIGNAL_BIN_S):
            seg = day[b * C.SIGNAL_BIN_S:(b + 1) * C.SIGNAL_BIN_S]
            ok = np.isfinite(seg)
            if ok.sum() >= C.SIGNAL_BIN_S / 3:
                smp.append([base + b * C.SIGNAL_BIN_S + C.SIGNAL_BIN_S // 2, round(float(seg[ok].mean()), digits)])
        if smp:
            out[sid] = {"label": label, "unit": unit, "source": source, "simulated": False, "samples": smp}
    return out


# ---------------------------------------------------------------- 4 screen

def cut_zoom(recs: dict, interim: Path, st: Status) -> int:
    """Each Zoom recording's timestamp, thumbnail and sound, cut out in one pass (pilot/zoom.py): r["face"], r["voice"].
    Returns how many recordings were cut."""
    n = 0
    for r in recs["zoom"]:
        if not r["video"]:
            continue
        z = r["zoom"]
        out = interim / "zoom" / Path(r["name"]).stem
        key = _key(r["key"], z.get("tile"), z.get("name_box"), z.get("stamp"), C.ZOOM, "zoom-cut-1")
        parts = _cached(out / "parts.json", key)
        if parts is None or not all(Path(p).exists() for p in parts.values() if p):
            st.step("cut", "running", f"{r['name']}: one pass over its {round(r['duration_s'] / 60)} min")
            parts = _store(out / "parts.json", key, Z.cut(r["path"], out, dict(z)))
        r["face"], r["voice"] = parts.get("face"), parts.get("voice")
        n += 1
    return n


def screen(films: list[dict], recs: dict, interim: Path, st: Status) -> dict:
    """{(recording name, film index): [x, y, w, h]} where a public-domain film plays on the shared screen, for its
    frames and keyframes when its own video was not uploaded. Nothing is taken from the screen for copyrighted films."""
    regions = {}
    for r in recs["zoom"]:
        if not r["video"]:
            continue
        for f in films:
            span = overlap(r, f["start_unix"], f["end_unix"])
            if f["masked"] or f["film_file"] or not span:
                continue
            key = _key(r["name"], r["duration_s"], r["start"], span)
            cache = interim / "screen" / f"region_{r['name']}_{f['index']}.json"
            reg = _cached(cache, key)
            if reg is None:
                reg = _store(cache, key, M.film_region(r["path"], r["video"], span[0], span[1] - span[0]) or [0, 0, *r["video"]])
            regions[(r["name"], f["index"])] = reg
            if reg == [0, 0, *r["video"]]:
                st.warn(f"{r['name']}, film {f['index']}: could not find where the film plays; using the whole screen")
    return regions


# ---------------------------------------------------------------- 5 speech

def speech(films: list[dict], recs: dict, interim: Path, st: Status, call: dict | None = None) -> dict:
    """{"you": [{t0, t1, text}], "film": [...], "heard": [...], "others": [{t0, t1, text, who}]} in unix seconds, by
    what each recording's sound holds (set on the upload page): the participant only (Zoom's local recording, which
    leaves out the computer's sound, or a webcam), the film only, or both mixed. A participant line that matches the
    film's sound at the same moment is the speakers, not them; a mixed line that matches it is the film. In a group
    call the transcript's lines are the participant's (you) or someone else's (others, by first name)."""
    jobs = []  # (where from, audio file, from second, seconds, unix time of that second, what the sound holds, cache name, key)
    for kind in C.KINDS:
        for r in recs[kind]:
            if not r["transcribe"]:
                continue
            for f in films:
                span = overlap(r, f["start_unix"] - C.MARGIN_S, f["end_unix"] + C.MARGIN_S)
                if not span:
                    continue
                for a in np.arange(span[0], span[1], C.AUDIO_CHUNK_S):
                    a, dur = float(a), float(min(C.AUDIO_CHUNK_S, span[1] - a))
                    jobs.append((kind, Path(r.get("voice") or r["path"]), a, dur, r["start"] + a, r["sound"], f"{kind}_{r['name']}_{int(a)}",
                                 _key(r["name"], r["duration_s"], r["start"], a, dur)))
    for f in films:  # a public-domain film's own sound, at the positions that played: its dialogue
        ff = f["film_file"]
        if not ff or not ff.get("audio"):
            continue
        for a, b, p in f["segments"]:
            for k in np.arange(0, b - a, C.AUDIO_CHUNK_S):
                at, dur = max(0.0, p + f["offset_s"] + float(k)), float(min(C.AUDIO_CHUNK_S, b - a - k))
                jobs.append((f"film{f['index']}", ff["path"], at, dur, a + float(k), "film", f"film{f['index']}_{int(at)}_{int(dur)}", _key(ff["key"], at, dur)))
    done = [0]

    def run(job):
        _, src, a, dur, unix0, sound, name, base = job
        key = _key(base, C.ASR_MODEL, C.ASR_LANGUAGE, C.SPEECH_ABOVE_FLOOR_DB, "voiced-2", AI.FAKE)
        cache = interim / "speech" / f"{name}.json"
        mp3 = interim / "speech" / f"{name}.mp3"
        x = M.pcm(mp3) if M.extract_audio(src, a, dur, mp3) else np.array([], dtype=np.float32)
        mp3.unlink(missing_ok=True)
        db = M.levels(x)
        segs = _cached(cache, key)
        if segs is None:
            segs = _store(cache, key, transcribe_voiced(x, db, mp3.with_suffix(".wav"), st))
        segs = clean_speech(segs, db)
        done[0] += 1
        st.step("speech", "running", f"{done[0]} of {len(jobs)} audio chunks")
        return sound, [{"t0": unix0 + s["t0"], "t1": unix0 + s["t1"], "text": s["text"]} for s in segs]

    with ThreadPoolExecutor(C.WORKERS) as ex:
        results = list(ex.map(run, jobs))
    by = {k: sorted((s for snd, segs in results if snd == k for s in segs), key=lambda s: s["t0"]) for k in ("participant", "film", "mixed")}
    subs = [x for f in films if f["movienet"] for x in F.to_clock(f["segments"], f["movienet"]["subtitles"], f["offset_s"])]
    film = sorted(by["film"] + subs, key=lambda s: s["t0"])  # MovieNet's subtitles are the film's dialogue too
    you = [s for s in by["participant"] if not _from_film(s, film)]
    heard = [s for s in by["mixed"] if not _from_film(s, film + you)]  # already counted as the film or the participant
    others, removed, mic = [], len(by["participant"]) - len(you), list(you)
    for x in (call or {}).get("lines", []):
        s = {"t0": x["t0"], "t1": x["t1"], "text": x["text"]}
        if _from_film(s, film):  # Zoom transcribed the shared film's sound
            removed += 1
        elif x["who"] == call["self"]:
            if not _from_film(s, mic):  # not already heard by their own microphone
                you.append({**s, "src": "transcript"})
        else:
            others.append({**s, "who": T.first_name(x["who"])})
    you.sort(key=lambda s: s["t0"])
    room_mic = any(sound == "participant" and where != "zoom" for where, _, _, _, _, sound, _, _ in jobs)  # Zoom leaves out the computer's sound
    if by["participant"] and not film and room_mic:
        st.warn("No recording of the film's sound alone to compare with: the webcam's lines may include the film's dialogue")
    return {"you": you, "film": film, "heard": heard, "others": others, "removed_as_film": removed, "subtitles": len(subs)}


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


def speaking_times(call: dict | None, a: float, b: float) -> list[float]:
    """When the participant starts each of their lines in [a, b) (unix), at least FACE_EVERY_S / 3 apart: the moments a
    group call's thumbnail shows them (Zoom's active speaker switches to whoever talks)."""
    out: list[float] = []
    for x in (call or {}).get("lines", []):
        if call.get("self") and x["who"] == call["self"] and a <= x["t0"] < b and (not out or x["t0"] - out[-1] >= C.FACE_EVERY_S / 3):
            out.append(x["t0"])
    return out


def describe_frames(films: list[dict], recs: dict, regions: dict, interim: Path, st: Status, call: dict | None = None) -> dict:
    """{"screen": [{t, text}], "face": [{t, text}]} in unix seconds. In a group call Zoom's thumbnail shows whoever
    speaks, so only the frames where the participant has just started speaking are described (none without a transcript)."""
    batches = []  # (what, cache file, key, [(unix t, jpg)])
    # faces from a webcam recording, or else from the thumbnail cut out of the Zoom recording (its name blacked out)
    faces = [(r, r["path"]) for r in recs["webcam"] if r["video"]] or [(r, Path(r["face"])) for r in recs["zoom"] if r.get("face")]
    for what, sources, every in (("screen", [(r, r["path"]) for r in recs["zoom"] if r["video"]], C.SCREEN_EVERY_S),
                                 ("face", faces, C.FACE_EVERY_S)):
        for r, src in sources:
            for f in films:
                if what == "screen" and (f["masked"] or f["film_file"]):
                    continue  # no frames of copyrighted films; a public-domain film's own video is read below
                span = overlap(r, f["start_unix"], f["end_unix"])
                if not span:
                    continue
                crop = regions.get((r["name"], f["index"])) if what == "screen" else None
                d = interim / "frames" / what / f"{Path(r['name']).stem}_{f['index']}"
                key = _key(r["name"], src.name, r["duration_s"], r["start"], span, crop, every, C.VLM_MODEL, AI.FAKE)
                if what == "face" and r.get("group"):  # only while the participant speaks
                    ts = speaking_times(call, r["start"] + span[0], r["start"] + span[1])
                    key = _key(key, ts)
                    if _cached(d / "frames.json", key) is None:
                        d.mkdir(parents=True, exist_ok=True)
                        for old in d.glob("*.jpg"):
                            old.unlink()
                        got = [[t, f"{k:05d}.jpg"] for k, t in enumerate(ts) if M.frame_at(src, t - r["start"] + 0.5, d / f"{k:05d}.jpg", C.FRAME_WIDTH)]
                        _store(d / "frames.json", key, got)
                elif _cached(d / "frames.json", key) is None:
                    shots = M.frames(src, span[0], span[1] - span[0], every, d, C.FRAME_WIDTH, crop)
                    _store(d / "frames.json", key, [[r["start"] + t, p.name] for t, p in shots])
                shots = [(t, d / n) for t, n in _cached(d / "frames.json", key)]
                for i in range(0, len(shots), C.FRAMES_PER_CALL):
                    part = shots[i:i + C.FRAMES_PER_CALL]
                    batches.append((what, d / f"desc_{i:05d}.json", _key(key, i), part))
    for f in films:  # a public-domain film's own video, at the positions that played
        ff = f["film_file"]
        if not ff or not ff.get("video"):
            continue
        for k, (a, b, p) in enumerate(f["segments"]):
            d = interim / "frames" / "film" / f"{f['index']}_{k:03d}"
            at = max(0.0, p + f["offset_s"])
            key = _key(ff["key"], a, b, at, C.SCREEN_EVERY_S, C.FRAME_WIDTH, C.VLM_MODEL, AI.FAKE)
            if _cached(d / "frames.json", key) is None:
                shots = M.frames(ff["path"], at, b - a, C.SCREEN_EVERY_S, d, C.FRAME_WIDTH)
                _store(d / "frames.json", key, [[a + (t - at), q.name] for t, q in shots])
            shots = [(t, d / n) for t, n in _cached(d / "frames.json", key)]
            for j in range(0, len(shots), C.FRAMES_PER_CALL):
                batches.append(("screen", d / f"desc_{j:05d}.json", _key(key, j), shots[j:j + C.FRAMES_PER_CALL]))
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
PLAYER pauses, skips and resumes | SCREEN what was on screen | FILM the film's dialogue | STORY what happens in the film
then, from a synopsis, with the characters in it | YOU what the participant said |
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
{masked}{group}"""
MASKED_NOTE = """The film's picture was not recorded for this film (copyright), so there are no SCREEN lines: rely on the dialogue,
the researcher's notes and the participant's reactions. Where you cannot tell what was on screen, describe what was heard."""
MOVIENET_NOTE = """The film's picture was not recorded for this film (copyright), so there are no SCREEN lines. Its FILM lines are the
film's subtitles and its STORY lines a synopsis of the scene playing then (both from the MovieNet dataset, placed where the
participant was in the film): use them for what happened, and name characters as the synopsis does."""
GROUP_NOTE = """
They watched together with {others} in a Zoom call ({people} people in all), hearing each other. OTHERS lines are what
the others said (from Zoom's transcript, by first name): never the participant's own words or feelings, but part of what
they heard, and a strong reaction from the group can mark a moment worth looking at. Judge the moments by the participant's
own signals first."""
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
    card, told = f.get("movienet"), set()  # each synopsis paragraph once, where it starts to play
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
        if card:
            got = [MN.at(card, p0, p1, f["offset_s"]) for p0, p1 in F.position_ranges(f["segments"], w, w1)]
            new = [x for g in got for x in g["story"] if x not in told]
            told.update(new)
            if new:
                who = sorted({n for g in got for n in g["characters"]})
                parts.append("STORY " + " ".join(new)[:500] + (f" (characters: {', '.join(who[:8])})" if who else ""))
        if s := inside(sp["you"], "t0"):
            parts.append("YOU " + " ".join(x["text"] for x in s)[:200])
        if s := inside(sp.get("others", []), "t0"):
            parts.append("OTHERS " + " / ".join(f"{x['who']}: {x['text']}" for x in s)[:260])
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


def _company(call: dict | None) -> bool:
    return bool(call) and call["people"] >= 2


def _names(call: dict) -> str:
    """The others in the call by first name ("Ana and Bo"), or how many of them when the transcript names no one."""
    n = [T.first_name(x) for x in call["others"]]
    k = call["people"] - 1
    if not n:
        return f"{k} other {'person' if k == 1 else 'people'}"
    return n[0] if len(n) == 1 else ", ".join(n[:-1]) + " and " + n[-1]


def _player(e: dict) -> str:
    if e["type"] == "seek":
        return f"skipped to {hmmss(e['film_s'])}" if e.get("film_s") is not None else "skipped"
    return {"play": "resumed", "pause": "paused", "stop": "stopped"}.get(e["type"], e["type"])


def hmmss(s: float | None) -> str:
    s = max(0, int(round(s or 0)))
    return f"{s // 3600}:{s // 60 % 60:02d}:{s % 60:02d}"


def find_events(f: dict, lines: list[str], interim: Path, st: Status, keep: bool = False, call: dict | None = None) -> dict:
    length = f["end_unix"] - f["start_unix"]
    v = f["viewing"]
    head = [f"Film: {f['title']}" + (f" ({f['year']})" if f.get("year") else "") + (f", watched on {v['host']}" if v.get("host") else "")
            + f"; the viewing lasted {mmss(length)}" + (f" of a {mmss(v['duration_s'])} film" if v.get("duration_s") else "") + ".",
            f"Researcher's notes: {f['notes']}" if f.get("notes") else ""]
    if c := f.get("movienet"):
        cast = ", ".join(f"{x['character']} ({x['name']})" if x.get("character") else x["name"] for x in c["cast"][:12] if x.get("name"))
        head += [x for x in (("Genres: " + ", ".join(c["genres"])) if c["genres"] else "",
                             ("Directed by " + ", ".join(c["director"])) if c["director"] else "",
                             f"Cast: {cast}" if cast else "", f"Overview: {c['overview']}" if c["overview"] else "") if x]
    head = [x for x in head if x]
    user = "\n".join([*head, "", *lines] if lines else [*head, "", "(nothing was recorded during the film)"])
    system = EVENTS_PROMPT.format(lo=C.EVENTS_PER_FILM[0], hi=C.EVENTS_PER_FILM[1], min_m=C.EVENT_MIN_S // 60, max_m=C.EVENT_MAX_S // 60,
                                  masked=(MOVIENET_NOTE if f.get("movienet") else MASKED_NOTE) if f["masked"] else "",
                                  group=GROUP_NOTE.format(others=_names(call), people=call["people"]) if _company(call) else "")
    key = _key(system, user, C.LLM_MODEL, AI.FAKE)
    cache = interim / f"events_{f['index']}.json"
    got = _cached(cache, key)
    if got is None and keep and cache.exists():  # heart rate only: the moments stay as they were (the lines hold heart rate)
        got = json.loads(cache.read_text(encoding="utf-8"))["value"]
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
           found: dict, st: Status, fr: dict | None = None, est: dict | None = None, call: dict | None = None) -> dict:
    date, tz = form["date"], int(form["tz_offset_min"])
    media_dir = C.EXPORT / "media" / pid / date
    shutil.rmtree(media_dir, ignore_errors=True)
    mism = R.mismatches(labs, signals, est)
    episodes = []
    for f in films:
        v = f["viewing"]
        fid = f"{pid}-{date}-film{f['index']}"
        film = {"title": f["title"], "year": int(f["year"]) if str(f.get("year") or "").isdigit() else None,
                "source": "public-domain" if not f["masked"] else "movienet", "masked": f["masked"]}
        for k, val in (("movienet_id", f.get("movienet_id")), ("host", v.get("host")), ("duration_s", v.get("duration_s")), ("viewing_id", v.get("viewing_id"))):
            if val:
                film[k] = val
        if f["offset_s"]:
            film["offset_s"] = f["offset_s"]
        if _company(call):  # watched together in a call: who with, by first name
            film["watched_with"] = {"people": call["people"], "others": [T.first_name(x) for x in call["others"]]}
        if c := f.get("movienet"):
            film.update({k: c[k] for k in ("genres", "director", "overview") if c.get(k)})
            film["characters"] = [{"name": x["character"], "actor": x["name"]} for x in c["cast"] if x.get("character")][:20]
        elif f["film_file"]:
            film["video_file"] = f["film_file"]["name"]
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
            scene = None
            if c := f.get("movienet"):  # what MovieNet says about the scenes that played during the event
                got = [MN.at(c, p0, p1, f["offset_s"]) for p0, p1 in F.position_ranges(f["segments"], s, t)]
                story = list(dict.fromkeys(x for g in got for x in g["story"]))
                if story:
                    scene = {"story": story, "characters": sorted({n for g in got for n in g["characters"]}), "source": "movienet"}
            if card := R.film_card(s, t, sp, fr or {}, scene):
                ep["film_scene"] = card
            if rx := R.reaction(s, t, sp, fr or {}, labs, signals, est, mism, ep["id"]):
                ep["reaction"] = rx
            rated = [x for x in labs if s <= x["t"] < t]
            if rated:
                ep["emotion_momentary"] = {k: round(float(np.mean([x[k] for x in rated])), 2) for k in ("valence", "arousal")}
            said = sorted([{"t": int(x["t0"]), "speaker": "You", "text": x["text"]} for x in sp["you"] if s <= x["t0"] < t]
                          + [{"t": int(x["t0"]), "speaker": x["who"], "text": x["text"]} for x in sp.get("others", []) if s <= x["t0"] < t],
                          key=lambda x: x["t"])
            if said:
                ep["audio"] = {"src": None, "transcript": said}
            if not f["masked"]:
                kf = keyframes(pid, date, ep["id"], recs, regions, f, s, t)
                src = film_clip(pid, date, ep, f)
                if kf or src:
                    ep["video"] = {"src": src, "keyframes": kf}
                ff = f["film_file"] if f["film_file"] and f["film_file"].get("video") else None
                if ff and ep.get("film_position"):  # the app's server cuts stills and clips the agent asks for from here
                    ep.setdefault("video", {"src": None, "keyframes": []})["cut"] = {"file": str(Path(ff["path"]).relative_to(C.RAW)), "offset_s": f["offset_s"],
                                          "from_s": ep["film_position"]["start_s"], "to_s": ep["film_position"]["end_s"]}
                if (tl := film_timeline(f, s, t, sp, fr or {})) and ep.get("film_scene") is not None:
                    ep["film_scene"]["timeline"] = tl[:80]
            episodes.append(ep)
    doc = {"date": date, "label": " and ".join(f["title"] for f in films), "participant_id": pid, "tz_offset_min": tz,
           "day_start": int(form["day_start"]),
           "episodes": sorted(episodes, key=lambda e: (e["start"], e.get("level") != "container")), "signals": signals,
           "labels": [{"t": x["t"], "valence": x["valence"], "arousal": x["arousal"], "source": x["source"]} for x in labs],
           "annotations": [], "processed_at": _now(),
           **({"emotion_est": est} if est and est.get("samples") else {}),
           "mismatches": [{**x, "episode_id": next((e["id"] for e in episodes if e.get("level") == "event" and e["start"] <= x["t"] < e["end"]), None)}
                          for x in mism],
           "processing": {"models": {"events": C.LLM_MODEL, "frames": C.VLM_MODEL, "speech": C.ASR_MODEL,
                                     **({"emotion": ", ".join(v["file"] for k, v in est["model"].items() if k != "kind")} if est and est.get("samples") else {})}, "fake": AI.FAKE,
                          "viewings": [{"film": f["index"], "viewing_id": f["viewing"]["viewing_id"], "start": f["start_unix"], "end": f["end_unix"],
                                        "film_source": film_source(f)} for f in films],
                          "recordings": {k: [{"name": r["name"], "start": r["start"], "start_source": r["start_source"], "sound": r["sound"],
                                              "duration_s": r["duration_s"], **({"participant_tile": r["tile"]} if r.get("tile") else {}),
                                              **({"cut": {k: bool(r.get(k)) for k in ("face", "voice")}} if r.get("zoom") else {}),
                                              **({"group": r["group"]} if r.get("group") else {}),
                                              **({"shared_from": r["shared_from"]} if r.get("shared_from") else {})} for r in v] for k, v in recs.items() if v},
                          **({"call": {"people": call["people"], "participant_in_zoom": bool(call["self"]), "transcripts": call["files"],
                                       "lines": len(call["lines"]), "others_lines": len(sp.get("others", []))}} if call else {})}}
    (C.EXPORT / "days" / pid).mkdir(parents=True, exist_ok=True)
    (C.EXPORT / "days" / pid / f"{date}.json").write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    update_manifest(pid, tz)
    return doc


def film_clip(pid: str, date: str, ep: dict, f: dict) -> str | None:
    """Public-domain films with their own video: the moment's stretch of the film as a playable clip (cached by its film
    position, so a re-run reuses it), for re-watching it in the app. None otherwise."""
    ff = f["film_file"] if f["film_file"] and f["film_file"].get("video") else None
    fp = ep.get("film_position")
    if not (C.CLIPS and ff and fp and fp["end_s"] > fp["start_s"]):
        return None
    a, b = fp["start_s"] + f["offset_s"], fp["end_s"] + f["offset_s"]
    name = f"{ep['id']}_clip_{int(a)}_{int(b)}.mp4"
    cache = C.INTERIM / pid / date / "clips" / name  # export clears media/<pid>/<date>, so clips are cut once into interim
    if not (cache.exists() or M.clip(ff["path"], a, b - a, cache, C.CLIP_HEIGHT)):
        return None
    rel = f"media/{pid}/{date}/{name}"
    out = C.EXPORT / rel
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(cache, out)
    except OSError:
        shutil.copyfile(cache, out)
    return rel


def film_timeline(f: dict, s: float, t: float, sp: dict, fr: dict) -> list[dict]:
    """What was on screen (every SCREEN_EVERY_S) and said in the film during [s, t), by film time "m:ss", for the agent to
    choose where to cut a still or a clip. Film data only."""
    out = []
    for x in fr.get("screen") or []:
        if s <= x["t"] < t and (p := V.film_position(f["viewing"]["clock"], x["t"])[0]) is not None:
            out.append((p, {"film": _mmss(p), "screen": x["text"]}))
    for x in sp.get("film") or []:
        if s <= x["t0"] < t and (p := V.film_position(f["viewing"]["clock"], x["t0"])[0]) is not None:
            out.append((p, {"film": _mmss(p), "line": x["text"]}))
    return [d for _, d in sorted(out, key=lambda x: x[0])]


def _mmss(s: float) -> str:
    s = int(round(s))
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"


def keyframes(pid: str, date: str, eid: str, recs: dict, regions: dict, f: dict, s: float, t: float) -> list[dict]:
    """Public-domain films only: frames from the film's own video at the positions that played, or else from the shared screen."""
    out = []
    ff = f["film_file"] if f["film_file"] and f["film_file"].get("video") else None
    for k in range(C.KEYFRAMES_PER_EVENT):
        u = s + (t - s) * (k + 0.5) / C.KEYFRAMES_PER_EVENT
        rel = f"media/{pid}/{date}/{eid}_{k}.jpg"
        if ff:
            pos, _ = V.film_position(f["viewing"]["clock"], u)
            if pos is not None and M.frame_at(ff["path"], max(0.0, pos + f["offset_s"]), C.EXPORT / rel, C.KEYFRAME_WIDTH):
                out.append({"t": int(u), "src": rel, "caption": None})
            continue
        r = next((r for r in recs["zoom"] if r["video"] and r["start"] <= u < r["start"] + r["duration_s"]), None)
        if not r:
            continue
        if M.frame_at(r["path"], u - r["start"], C.EXPORT / rel, C.KEYFRAME_WIDTH, regions.get((r["name"], f["index"]))):
            out.append({"t": int(u), "src": rel, "caption": None})
    return out


def film_source(f: dict) -> str:
    """Where processing learnt about the film itself, in words."""
    if f["film_file"]:
        return f"its own video ({f['film_file']['name']})"
    if f.get("movienet"):
        return f"MovieNet {f.get('movienet_id') or ''} ({f.get('movienet_source')})".replace("  ", " ")
    return "the shared screen" if not f["masked"] else "nothing (no MovieNet data)"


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
    # every participant again from their day files, not only this one: another upload processed at the same time may
    # have written the manifest after this one read it (the site also reads the day files, see server/palace.ts)
    parts = []
    for folder in sorted(p for p in (C.EXPORT / "days").iterdir() if p.is_dir()):
        days = []
        for f in sorted(folder.glob("*.json")):
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            days.append({"date": d["date"], "label": d.get("label"), "episodes": sum(e.get("level") == "event" for e in d["episodes"]),
                         "has_physio": "hr" in d.get("signals", {})})
        if days:
            parts.append({"id": folder.name, "name": folder.name, "has_physio": any(d["has_physio"] for d in days), "physio_simulated": False, "days": days})
    m["participants"] = parts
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


def trust_words(test: dict) -> str:
    """How far this person's own model can be trusted, in words, from its held-out test: the lower of the high-vs-low
    AUROC and the same within each film (the estimate is shown within one moment of one film, where a difference
    between the films' overall levels does not help)."""
    hl = test.get("high_low")
    if hl is None:
        return "not tested on this person's own ratings"
    within = test.get("hl_film")
    worst = min(hl, within) if within is not None else hl
    if worst < 0.55:
        why = " within a film" if within is not None and within < hl and within < 0.55 <= hl else ""
        return f"no better than chance at telling this person's higher and lower ratings apart{why}: do not rely on it"
    if worst < 0.65:
        return "a little better than chance for this person"
    return "better than chance for this person, though tested on few ratings, so it may follow a film's overall level more than moment-to-moment changes"


def personal_estimate(films: list[dict], models: dict, st: Status, pid: str) -> dict | None:
    """This participant's own models (pilot/emotion.load_personal), one film at a time: each film's recording is
    normalised on its own, centred on the film's resting baseline when the model asks for it, as in training."""
    merged, per_film, first = {}, [], None
    for f in sorted(films, key=lambda f: f["start_unix"]):
        b = f["viewing"].get("baseline") or {}
        base = (b["from"] / 1000, b["to"] / 1000) if b.get("from") and b.get("to") else None
        dirs = [Path(d) for d in f["viewing"]["recordings"]]
        est = E.estimate(dirs, 0, float("inf"), models, baseline=base) if dirs else None
        if not est or not est.get("samples"):
            st.warn(f"Film {f['index']}: no estimate from {pid}'s own models" + (f" ({est['skipped']})" if est and est.get("skipped") else ""))
            continue
        first = first or est
        lo, hi = f["start_unix"] - C.MARGIN_S, f["end_unix"] + C.MARGIN_S + 60
        kept = [x for x in est["samples"] if lo <= x[0] <= hi and x[0] not in merged]
        merged.update({x[0]: x for x in kept})
        per_film.append({"film": f["index"], "minutes": len(kept), "baseline": bool(base), "normalised": est.get("normalised"),
                         "calibration": est.get("calibration")})
        if not base and any(m.meta.get("norm_mode") == "baseline" for m in models.values()):
            st.warn(f"Film {f['index']} has no resting baseline: {pid}'s model is centred on the film's own median instead")
    if not first:
        return None
    est = first | {"samples": [merged[t] for t in sorted(merged)], "minutes": len(merged), "per_film": per_film}
    info = {k: m.meta.get("personal", {}) for k, m in models.items()}
    est["model"] = {k: {"file": f"personal/{pid}/{m.file}", "features": m.features, "classes": m.classes} for k, m in models.items()} | {
        "kind": next(iter(models.values())).meta.get("kind")}
    est["accuracy"] = {k: {"personal_test_auroc_7class": i.get("test", {}).get("macro"),
                           "personal_test_auroc_high_vs_low": i.get("test", {}).get("high_low"),
                           "personal_test_auroc_high_vs_low_within_film": i.get("test", {}).get("hl_film"),
                           "tested_on": f"{i.get('labels')} of this person's ratings ({i.get('test', {}).get('how', '')})",
                           "plain": trust_words(i.get("test", {}))} for k, i in info.items()}
    # a person's best model can be the general one unchanged (calibrating did not help on their held-out ratings)
    calibrated = [k for k, i in info.items() if i.get("variant") not in (None, "base_day")]
    films = ", ".join(sorted({x for i in info.values() for x in i.get("films") or []})) or "earlier films"
    est["personal_model"] = {"pid": pid, "calibrated": calibrated,
                             "models": {k: {"variant": i.get("variant"), "method": i.get("method"), "test": i.get("test"),
                                            "labels": i.get("labels"), "films": i.get("films")} for k, i in info.items()},
                             "plain": f"Chosen for this person by testing on their own ratings ({films}): " + "; ".join(
                                 f"{k} {'calibrated on those ratings' if k in calibrated else 'the general model unchanged, since calibrating did not help'}"
                                 for k in info)}
    est["note"] = ("Estimates from heart rate and heart rate variability with this person's own models, still weak: use them to "
                   "ask, never to tell them how they felt.")
    est["scale"] = "1-5, like the ratings (the model's expected 1-7 rating, mapped onto 1-5)"
    return est


def body_estimate(films: list[dict], labs: list[dict], st: Status, pid: str, date: str, interim: Path) -> dict | None:
    """The emotion model's per-minute arousal and valence over the films (pilot/emotion.py): this participant's own models
    when they have them, else the general model adjusted to their ratings from earlier films (pilot/personal.py), or None
    (no weights or no PPG)."""
    own = E.load_personal(pid)
    if own:
        return personal_estimate(films, own, st, pid)
    models = E.load_models()
    if not models:
        st.warn(f"No emotion model weights in {C.EMOTION_MODELS_DIR}: no arousal estimate from the body (see pilot/emotion.py)")
        return None
    dirs = [Path(d) for f in films for d in f["viewing"]["recordings"]]
    est = E.estimate(dirs, 0, float("inf"), models)  # all of each recording: more minutes to learn the person's usual level from
    if est and est.get("skipped"):
        st.warn(f"No arousal estimate from the body: {est['skipped']}")
    z = est.pop("_z", None) if est else None
    if est and est.get("samples") and z and "arousal" in est["model"]:
        P.personalise(est, z, labs, films, pid, date, interim)
    return est


def run(pid: str, date: str, only: str | None = None) -> int:
    """Process one upload; only="body" redoes the heart rate, movement and estimates and keeps the rest (see the top)."""
    dirs = C.day_dirs(pid, date)
    raw, interim = dirs["raw"], dirs["interim"]
    interim.mkdir(parents=True, exist_ok=True)
    st = Status(interim / "status.json")
    if only:
        st.doc["mode"] = only
    t_start = time.time()
    AI.BLOCKED = None
    try:
        form = json.loads((raw / "day.json").read_text(encoding="utf-8"))
        if only == "body":
            last = C.EXPORT / "days" / pid / f"{date}.json"
            if not last.exists():
                raise RuntimeError("This upload has not been processed yet: use Save and process (heart rate only needs a full run first)")
            rec = json.loads(last.read_text(encoding="utf-8")).get("processing", {}).get("recordings", {})
            form["_kept_starts"] = {f"{k}/{r['name']}": r for k, rs in rec.items() for r in rs}
            AI.BLOCKED = ("Redoing the heart rate sends nothing to OpenAI, but part of the last run (its speech, frames or moments) "
                          "is missing or out of date: use Save and process again")
        st.step("check")
        films = read_viewings(form, pid, raw, interim, st)
        tz = next((f["viewing"]["tz_offset_min"] for f in films if f["viewing"]["tz_offset_min"] is not None), None)
        if tz is not None and tz != int(form["tz_offset_min"]):
            st.warn(f"The viewing exports were recorded at UTC{tz / 60:+g}, not the upload page's UTC{int(form['tz_offset_min']) / 60:+g}: using the exports'")
            form["tz_offset_min"] = tz
        tz = int(form["tz_offset_min"])
        form["day_start"] = anchor(films, date, tz)  # the date is only the upload's name: films from any day are fine
        recs = check(form, films, raw, interim, st)
        call = group_call(form, films, recs, raw, st)
        st.step("check", "done", f"{n_(len(films), 'film')} (" + "; ".join(f"{f['title']}, {_clock(f['start_unix'], tz)}–{_clock(f['end_unix'], tz)}, "
                                                                     f"from {film_source(f)}" for f in films)
                + f"); {n_(len(recs['zoom']), 'Zoom file')}, {n_(len(recs['webcam']), 'webcam file')}"
                + (f"; a call of {call['people']} people" + (f", transcript of {n_(len(call['lines']), 'line')}"
                   + (f" ({call['self']} is the participant)" if call["self"] else "") if call["lines"] else ", no transcript") if call else ""))

        st.step("watch")
        signals = watch_signals(films, raw, form["day_start"], st)
        n_hr = len(signals.get("hr", {}).get("samples", []))
        if 0 < n_hr * C.SIGNAL_BIN_S < 30 * 60:
            st.warn("Less than 30 min of heart rate in this upload: the app needs at least 30 min to know the participant's usual "
                    "level, so it cannot compare their sketch with their body and they cannot reflect on these films")
        st.step("watch", "done", f"{n_hr * C.SIGNAL_BIN_S // 60} min of heart rate" if n_hr else "no heart rate")

        st.step("labels")
        labs = ratings(films)
        st.step("labels", "done", f"{n_(len(labs), 'rating')}, {sum(x['source'] == 'mark' for x in labs)} of them moments the participant marked")

        st.step("body")
        est = body_estimate(films, labs, st, pid, date, interim)
        n_mm = len(R.mismatches(labs, signals, est))
        if est and est.get("samples"):
            got = f"{est['minutes']} min of arousal estimates"
            if pm := est.get("personal_model"):
                got = (f"{est['minutes']} min of arousal and valence estimates from {pid}'s own models ("
                       + ", ".join(f"{k}: {v['variant']}, tested high vs low {(v.get('test') or {}).get('high_low')}" for k, v in pm["models"].items()) + ")")
            for r in (est.get("personal") or {}).get("films", []):
                c = r["check"]
                got += (f"; film {r['film']} personalised from {r['trained_on']} earlier ratings (follows its {c['n']} ratings: "
                        f"general r={c.get('r_general')}, personal r={c.get('r_personal')})" if r["used"] else
                        f"; film {r['film']} general model ({r['trained_on']} earlier ratings, {C.PERSONAL['min_pairs']} needed)")
        elif est:
            got = est["skipped"]
        else:
            got = "no emotion model weights" if not E.load_models() else "no PPG long enough for the model's 5-minute window"
        st.step("body", "done" if est and est.get("samples") else "skipped", f"{got}; {n_(n_mm, 'rating')} disagreeing with the body")

        st.step("cut")
        n_cut = cut_zoom(recs, interim, st)
        got = [w for w, k in (("timestamp", "stamp"), ("face", "tile")) if any(r.get("zoom", {}).get(k) for r in recs["zoom"])]
        st.step("cut", "done" if n_cut else "skipped",
                f"{n_(n_cut, 'Zoom recording')}: " + ", ".join(got + ["sound"]) if n_cut else "no Zoom video")

        st.step("screen")
        regions = screen(films, recs, interim, st)
        pd = [f for f in films if not f["masked"] and not f["film_file"]]
        st.step("screen", "done" if pd and recs["zoom"] else "skipped",
                f"film found on screen for {n_(len(regions), 'film')}" if pd and recs["zoom"]
                else "no Zoom recording" if not recs["zoom"]
                else "every public-domain film has its own video: nothing is taken from the shared screen" if any(not f["masked"] for f in films)
                else "no public-domain film: nothing is taken from the shared screen")

        st.step("speech")
        sp = speech(films, recs, interim, st, call)
        st.step("speech", "done", f"{n_(len(sp['you']), 'line')} from the participant, {len(sp['film'])} from the film, {len(sp['heard'])} mixed"
                + (f", {len(sp['others'])} from the others in the call" if call else "")
                + (f" ({sp['subtitles']} of the film's from MovieNet's subtitles)" if sp["subtitles"] else "")
                + (f" ({n_(sp['removed_as_film'], 'line')} turned out to be the film's sound)" if sp["removed_as_film"] else ""))

        st.step("frames")
        fr = describe_frames(films, recs, regions, interim, st, call)
        st.step("frames", "done", f"{len(fr['screen'])} screen and {len(fr['face'])} face descriptions")

        st.step("events")
        found = {}
        for f in films:
            st.step("events", "running", f"film {f['index']}: {f['title']}")
            found[f["index"]] = find_events(f, film_lines(f, sp, fr, signals, labs), interim, st, keep=only == "body", call=call)
        st.step("events", "done", ("kept from the last run: " if only == "body" else "") + ", ".join(f"{n_(len(found[f['index']]['events']), 'event')} in {f['title']}" for f in films))

        st.step("export")
        doc = export(pid, form, films, recs, regions, sp, signals, labs, found, st, fr, est, call)
        st.step("export", "done", f"data/datasets/pilot/days/{pid}/{date}.json")
        st.doc["result"] = {"events": sum(e.get("level") == "event" for e in doc["episodes"]), "has_hr": "hr" in doc["signals"],
                            "dataset": "pilot", "seconds": round(time.time() - t_start), **({"only": only} if only else {})}
        st.doc["state"] = "done"
    except Exception as e:  # noqa: BLE001  (reported on the researcher page)
        traceback.print_exc()
        st.doc["state"], st.doc["error"] = "failed", f"{type(e).__name__}: {e}" if not isinstance(e, (ValueError, RuntimeError)) else str(e)
        for s in st.doc["steps"]:
            if s["state"] == "running":
                s["state"] = "failed"
    except SystemExit as e:
        st.doc["state"], st.doc["error"] = "failed", str(e)
    AI.BLOCKED = None
    st.doc["finished_at"] = _now()
    st.write()
    return 0 if st.doc["state"] == "done" else 1
