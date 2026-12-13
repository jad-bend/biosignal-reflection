"""Pilot day processing (pilot/): watch files, viewing exports, start times, events, and one whole day end to end on
small generated viewing exports and recordings, with the OpenAI calls replaced by canned answers (nothing is sent)."""

from __future__ import annotations

import gzip
import json
import subprocess
import zipfile
from pathlib import Path
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from pilot import config as C
from pilot import media as M
from pilot import openai_api as AI
from pilot import process as P
from pilot import viewing as V
from pilot import watch as W
from pilot import zoom as Z

TZ = -300  # US Eastern, winter


def test_watch_csvs_become_per_second_series_and_off_wrist_is_dropped(tmp_path):
    t0 = 1765180800_000  # ms
    (tmp_path / "hr.csv").write_text("t,bpm,status\n" + "".join(f"{t0 + i * 500},{60 + i},1\n" for i in range(6))
                                     + f"{t0 + 3000},0,1\n{t0 + 3500},250,1\n{t0 + 4000},70,-1\n", encoding="utf-8")
    with gzip.open(tmp_path / "accel_part2.csv.gz", "wt", encoding="utf-8") as f:
        f.write("t,x,y,z\n" + "".join(f"{t0 + i * 200},0,0,{9.8 + (i % 2)}\n" for i in range(10)))
    (tmp_path / "offbody.csv").write_text(f"t,on_wrist\n{t0},1\n{t0 + 2000},0\n", encoding="utf-8")
    (tmp_path / "hrv_notes.csv").write_text("t,x\n1,2\n", encoding="utf-8")  # not "hr": must be ignored
    out = W.load(tmp_path)
    t, v = out["hr"]
    assert list(t) == [t0 // 1000, t0 // 1000 + 1]  # seconds 2+ are off the wrist; bad rows dropped
    assert list(v) == [60.5, 62.5]  # median of the two readings in each second
    t, v = out["motion"]
    assert list(t) == [t0 // 1000, t0 // 1000 + 1] and v[0] == pytest.approx(0.4899, abs=1e-3)


def test_watch_logger_files_load_with_a_broken_last_line_and_ppg_ignored(tmp_path):
    t0 = 1796698800000
    (tmp_path / "hr_2026-12-08_09.csv").write_text("t,bpm,status\n" + "".join(f"{t0 + i * 1000},{100 + i},3\n" for i in range(5))
                                                    + f"{t0 + 5000},0.0,-1\n{t0 + 6000},10", encoding="utf-8")  # cut mid-line
    (tmp_path / "hr_2026-12-08_10.csv").write_text("t,bpm,status\n", encoding="utf-8")  # header only
    (tmp_path / "ppg_2026-12-08_09.csv").write_text("t,ppg,ppg_b,ppg_c,aux_a,aux_b,flag\n" f"{t0},2291782,2773913,2761493,2097592,2098092,1\n",
                                                     encoding="utf-8")
    out = W.load(tmp_path)
    t, v = out["hr"]
    assert list(v) == [100, 101, 102, 103, 104] and t[0] == t0 // 1000  # no-contact row and the broken line dropped
    assert set(out) == {"hr"}


def test_local_times_and_day_start():
    assert P.local_unix("2026-12-08", "00:00", TZ) == 1796706000  # 2026-12-08 00:00 at UTC-5
    assert P.local_unix("2026-12-08", "14:30:15", TZ) == 1796706000 + 14 * 3600 + 30 * 60 + 15


def test_ratings_map_onto_one_to_five():
    assert P.to_five(7, 1, 7) == 5 and P.to_five(4, 1, 7) == 3 and P.to_five(1, 1, 7) == 1 and P.to_five(9, 1, 9) == 5


def test_a_viewing_export_is_read_with_its_pauses_skips_ratings_and_flashes(tmp_path):
    t0 = P.local_unix("2026-12-11", "14:00", TZ)
    folder = V.extract(_viewing_zip(tmp_path / "v.zip", "P09", "harbour", rec=(t0, t0 + 600), play=t0 + 60, stop=t0 + 540,
                                    pause=(t0 + 120, t0 + 150), seek_to=900, ratings=[(t0 + 100, "mark", 7, 7)]), tmp_path / "out")
    v = V.load(folder)
    assert (v["pid"], v["title"], v["host"], v["tz_offset_min"]) == ("P09", "The Harbour Light", "archive.org", TZ)
    assert (v["start"], v["end"]) == (t0 + 60, t0 + 540) and [x["t"] for x in v["flashes"]] == [t0 + 1, t0 + 599]
    assert V.film_position(v["clock"], t0 + 110) == (pytest.approx(60), True)  # 50 s in, from film 0:10
    assert V.film_position(v["clock"], t0 + 140) == (pytest.approx(70), False)  # paused at 1:10
    assert V.film_position(v["clock"], t0 + 160) == (pytest.approx(910), True)  # skipped to 15:00 on resuming
    s = V.summary(v)
    assert (s["pauses"], s["seeks"], s["ratings"], s["marks"], s["recordings"], s["flashes"], s["problems"]) == (1, 1, 1, 1, 1, 2, [])
    assert s["hr_rows"] == 600 and s["played_s"] == 450
    assert not (tmp_path / "out" / "__MACOSX").exists()


def test_a_viewing_export_can_come_as_separate_files(tmp_path):
    t0 = P.local_unix("2026-12-11", "14:00", TZ)
    z = _viewing_zip(tmp_path / "v.zip", "P09", "harbour", rec=(t0, t0 + 600), play=t0 + 60, stop=t0 + 540,
                     pause=(t0 + 120, t0 + 150), seek_to=900, ratings=[(t0 + 100, "mark", 7, 7), (t0 + 200, "asked", 4, 1)])
    flat = tmp_path / "flat"  # only the files that matter, uploaded one by one (no aligned/ files, no folders)
    flat.mkdir()
    with zipfile.ZipFile(z) as zz:
        for n in zz.namelist():
            if not n.startswith("__") and n.split("/")[-1] in V.USED:
                (flat / n.split("/")[-1]).write_bytes(zz.read(n))
    a, b = V.load(V.extract(z, tmp_path / "x")), V.load(flat)
    assert V.summary(a) == V.summary(b) and b["tz_offset_min"] == TZ  # the time zone from Biosignal Live's events.csv
    rows = V.write_streams(a, tmp_path / "sa")
    assert V.write_streams(b, tmp_path / "sb") == rows and rows["ratings.csv"] == 2 and rows["heart_rate.csv"] == 600
    for f in (tmp_path / "sa").iterdir():
        assert f.read_text(encoding="utf-8") == (tmp_path / "sb" / f.name).read_text(encoding="utf-8"), f.name
    assert (tmp_path / "sa" / "ratings.csv").read_text(encoding="utf-8").splitlines()[1].endswith(",mark,7.0,7.0,7,5.0,5.0")


def test_recording_start_from_zoom_and_obs_file_names():
    assert M.start_from_name("GMT20261211-190312_Recording_1920x1080.mp4", TZ) == datetime(2026, 12, 11, 19, 3, 12, tzinfo=timezone.utc).timestamp()
    assert M.start_from_name("2026-12-11 14-03-12.mkv", TZ) == P.local_unix("2026-12-11", "14:03:12", TZ)
    assert M.start_from_name("webcam_20261211_140312.mp4", TZ) == P.local_unix("2026-12-11", "14:03:12", TZ)
    assert M.start_from_name("video1191426375.mp4", TZ) is None


def test_events_are_kept_in_the_film_ordered_apart_and_at_least_four_minutes():
    ev = lambda a, b: {"start": a, "end": b, "title": "x", "summary": "", "why": ""}  # noqa: E731
    out = P.tidy_events([ev("10:00", "11:00"), ev("2:00", "9:00"), ev("8:30", "30:00"), ev("x", "1:00"), ev("88:00", "95:00")], 90 * 60)
    spans = [(e["start_s"], e["end_s"]) for e in out]
    assert spans[0] == (120, 120 + min(420, C.EVENT_MAX_S))  # 2:00-9:00, cut to the longest a moment may be
    assert all(b - a >= C.EVENT_MIN_S and b - a <= C.EVENT_MAX_S for a, b in spans[:-1])
    assert all(spans[i][1] <= spans[i + 1][0] for i in range(len(spans) - 1))
    assert spans[-1][1] == 90 * 60  # clamped to the film


def test_webcam_lines_that_are_the_films_sound_are_not_the_participant():
    film = [{"t0": 100, "t1": 104, "text": "Get to the lighthouse before the storm!"}]
    assert P._from_film({"t0": 101, "text": "get to the lighthouse before the storm"}, film)
    assert not P._from_film({"t0": 102, "text": "Oh no, not again."}, film)
    assert not P._from_film({"t0": 400, "text": "Get to the lighthouse before the storm!"}, film)


# ------------------------------------------------------------------ end to end

def _ffmpeg(*args):
    subprocess.run([C.ffmpeg(), "-v", "error", "-y", *args], check=True)


def _ppg(t0: float, t1: float, fs: float = 25.0):
    """Raw optical counts like the Galaxy Watch's: a dip per beat, at the heart rate of the hr.csv written beside it."""
    rng = np.random.default_rng(int(t0) % 1000)
    t = np.arange(t0, t1, 1 / fs)
    bpm = 70 + 10 * np.sin(t / 60)
    phase = np.cumsum(bpm / 60 / fs) + 0.02 * rng.standard_normal(len(t)).cumsum() / np.sqrt(len(t))
    x = 2_000_000 - 4000 * np.clip(np.sin(2 * np.pi * phase), 0, None) ** 3 + 80 * rng.standard_normal(len(t))
    return zip(t, x)


def _emotion_models(d: Path) -> Path:
    """Stand-ins for the 7-class models (the real weights are not in git): arousal rises with heart rate."""
    d.mkdir(parents=True, exist_ok=True)
    feats = ["HR", "MeanNN", "MedianNN", "RMSSD", "SDSD", "pNN50", "pNN20", "SD1"]
    for target in ("arousal", "valence"):
        coef = [[(k - 3) * (0.8 if f == "HR" and target == "arousal" else 0.0) for f in feats] for k in range(7)]
        meta = {"kind": "logistic_regression", "target": target, "classes": 7, "features": feats, "class_index": list(range(7)),
                "window_s": 300, "class_meaning": "0..6 = -3..+3 (3 neutral)"}
        (d / f"{target}_7class.lr.json").write_text(json.dumps({"meta": meta, "mean": [0] * 8, "scale": [1] * 8, "coef": coef,
                                                                 "intercept": [0] * 7}), encoding="utf-8")
    return d


def _viewing_zip(path, pid, label, rec, play, stop, pause=None, seek_to=None, ratings=(), title="The Harbour Light | archive.org",
                 host="archive.org", tz=TZ):
    """A viewing export like the study's (watcher_log.json, film_clock.jsonl, aligned/, biosignal-live/<session>/), with
    one Biosignal Live recording over rec = (start, end) unix s that flashed 1 s after it started and 1 s before it stopped."""
    ms = lambda t: int(round(t * 1000))  # noqa: E731
    local = lambda t: (datetime.fromtimestamp(t, timezone.utc) + timedelta(minutes=tz)).strftime("%Y-%m-%d %H:%M:%S.%f")[:23]  # noqa: E731
    clock, pos, playing = [], 10.0, True
    events = [{"wall_ms": ms(play), "film_s": pos, "type": "play", "detail": ""}]
    for t in range(int(play), int(stop) + 1):
        if pause and t == int(pause[0]):
            playing = False
            events.append({"wall_ms": ms(t), "film_s": pos, "type": "pause", "detail": ""})
        if pause and t == int(pause[1]):
            playing = True
            if seek_to is not None:
                events.append({"wall_ms": ms(t), "film_s": seek_to, "type": "seek", "detail": f"{pos:.0f}->{seek_to}"})
                pos = float(seek_to)
            events.append({"wall_ms": ms(t), "film_s": pos, "type": "play", "detail": ""})
        clock.append([ms(t), pos, 1 if playing else 0])
        pos += 1 if playing else 0
    events.append({"wall_ms": ms(stop), "film_s": pos, "type": "stop", "detail": ""})
    log = {"version": 1, "viewing_id": f"{pid}_{label}", "pid": pid, "film": {"title": label, "file_name": "", "file_size": 0, "duration_s": 3600},
           "settings": {"label_every_min": 5, "label_scale": 7, "mode": "tab"}, "clock": clock, "events": events,
           "labels": [{"shown_wall_ms": ms(t) - 1000, "answered_wall_ms": ms(t), "valence": v, "arousal": a} for t, src, v, a in ratings if src != "mark"],
           "marks": [{"wall_ms": ms(t), "valence": v, "arousal": a} for t, src, v, a in ratings if src == "mark"],
           "syncs": [], "finished": True, "baseline": None}
    fc = "".join(json.dumps({"source": f"{host}/film", "wall": c[0], "t": c[1], "paused": not c[2], "duration": 3600, "title": title, "host": host}) + "\n"
                 for c in clock)
    hr = "t,t_watch,bpm,status\n" + "".join(f"{ms(t)},{ms(t) - 290},{70 + 10 * np.sin(t / 60):.1f},3\n" for t in range(int(rec[0]), int(rec[1])))
    ppg = "t,t_watch,ppg,ppg_b,ppg_c\n" + "".join(f"{ms(t)},0,{x:.0f},{x + 600000:.0f},{x + 610000:.0f}\n" for t, x in _ppg(*rec))
    accel = "t,t_watch,x,y,z\n" + "".join(f"{ms(t + k / 5)},0,0.{k},0.1,9.8\n" for t in range(int(rec[0]), int(rec[1])) for k in range(5))
    bl = f"biosignal-live/{local(rec[0])[:10]}_{label}/"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("README.txt", f"{pid} watching {label}\n")
        z.writestr("watcher_log.json", json.dumps(log))
        z.writestr("film_clock.jsonl", fc)
        z.writestr("aligned/film_events.csv", "wall_ms,local_time,film_s,type,detail\n" + "".join(
            f"{e['wall_ms']},{local(e['wall_ms'] / 1000)},{e['film_s']},{e['type']},{e['detail']}\n" for e in events))
        z.writestr("aligned/self_report.csv", "source,wall_ms,local_time,film_s,valence,arousal,scale\n" + "".join(
            f"{'mark' if src == 'mark' else 'watcher_question'},{ms(t)},{local(t)},,{v},{a},7\n" for t, src, v, a in ratings))
        z.writestr(bl + "hr.csv", hr)
        z.writestr(bl + "accel.csv", accel)
        z.writestr(bl + "ppg.csv", ppg)
        z.writestr(bl + "wrist.csv", f"t,t_watch,on_wrist\n{ms(rec[0] - 30)},0,1\n")
        z.writestr(bl + "events.csv", "t,local_time,kind,label\n" + "".join(
            f"{ms(t)},{local(t)},{k},{lab}\n" for t, k, lab in ((rec[0], "start", label), (rec[0] + 1, "sync_flash", "recording start"),
                                                              (rec[1] - 1, "sync_flash", "recording stop"), (rec[1], "stop", label))))
        z.writestr(bl + "session.json", json.dumps({"participant": pid, "label": label, "started": ms(rec[0]), "stopped": ms(rec[1])}))
        z.writestr("__MACOSX/._watcher_log.json", "junk")
    return path


@pytest.fixture
def pilot_day(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "RAW", tmp_path / "raw")
    monkeypatch.setattr(C, "INTERIM", tmp_path / "interim")
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    monkeypatch.setattr(AI, "FAKE", True)
    monkeypatch.setattr(C, "EMOTION_MODELS_DIR", _emotion_models(tmp_path / "models"))
    monkeypatch.setattr(C, "EMOTION_MIN_CALIBRATION_MIN", 3)
    pid, date = "P09", "2026-12-11"
    raw = C.RAW / pid / date
    at = lambda hhmmss: P.local_unix(date, hhmmss, TZ)  # noqa: E731
    for d in ("zoom", "viewing1", "viewing2"):
        (raw / d).mkdir(parents=True)
    # film 1 (public domain): Biosignal Live 13:59-14:09:30, played 14:01-14:09 with a pause and a skip, two ratings
    _viewing_zip(raw / "viewing1" / "P09_harbour.zip", pid, "harbour", rec=(at("13:59"), at("14:09:30")), play=at("14:01"), stop=at("14:09"),
                 pause=(at("14:04"), at("14:04:30")), seek_to=900, ratings=[(at("14:03"), "mark", 7, 7), (at("14:05"), "asked", 4, 1)])
    # film 2 (MovieNet, masked): Biosignal Live 14:09:40-14:18, played 14:10-14:17
    _viewing_zip(raw / "viewing2" / "P09_train.zip", pid, "train", rec=(at("14:09:40"), at("14:18")), play=at("14:10"), stop=at("14:17"),
                 ratings=[(at("14:12"), "asked", 1, 4)], title="Night Train North | example.tv", host="example.tv")
    # Zoom, started 13:58:00 (nothing in its name says so): a grey screen with the film (noise) in a 160x90 box at (80, 45)
    # and Biosignal Live's window at (250, 130), which flashes white with each recording's start and stop; one white flash
    # in the film (a lightning strike) to ignore. Its sound is also uploaded alone, as Zoom's audio-only file.
    zoom0, dur = at("13:58"), 21 * 60
    flashes = [x - zoom0 for x in (at("13:59:01"), at("14:09:29"), at("14:09:41"), at("14:17:59"))] + [300.0]
    boxes = ",".join(f"drawbox=x={250 if t != 300 else 90}:y={130 if t != 300 else 50}:w=60:h=40:color=white:t=fill:enable='between(t,{t},{t + 0.4})'"
                     for t in flashes)
    _ffmpeg("-f", "lavfi", "-i", f"color=gray:s=320x180:r=10:d={dur}", "-f", "lavfi", "-i", f"testsrc=s=160x90:r=10:d={dur}",
            "-f", "lavfi", "-i", f"sine=f=440:d={dur}", "-filter_complex",
            f"[1]noise=alls=90:allf=t[f];[0][f]overlay=80:45,drawbox=x=250:y=130:w=60:h=40:color=0x202020:t=fill,{boxes}",
            "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(raw / "zoom" / "zoom_recording.mp4"))
    _ffmpeg("-i", str(raw / "zoom" / "zoom_recording.mp4"), "-vn", "-c:a", "copy", str(raw / "zoom" / "audio_only.m4a"))
    # the Zoom files hold the film's sound with the voices ("Share sound" on), so they are marked as mixed
    form = {"version": 1, "participant": pid, "date": date, "tz_offset_min": TZ,
            "recordings": {"zoom/zoom_recording.mp4": {"sound": "mixed"}, "zoom/audio_only.m4a": {"sound": "mixed"}},
            "films": [{"title": "", "year": "1934", "source": "public-domain"},
                      {"title": "Night Train North", "year": "2008", "source": "movienet", "movienet_id": "tt0000001",
                       "notes": "A thriller on a night train."}]}
    (raw / "day.json").write_text(json.dumps(form), encoding="utf-8")
    return pid, date, zoom0


def test_a_whole_day_is_processed_into_film_events(pilot_day):
    pid, date, zoom0 = pilot_day
    assert P.run(pid, date) == 0
    status = json.loads((C.INTERIM / pid / date / "status.json").read_text(encoding="utf-8"))
    assert status["state"] == "done" and all(s["state"] == "done" for s in status["steps"]), status
    doc = json.loads((C.EXPORT / "days" / pid / f"{date}.json").read_text(encoding="utf-8"))
    films = [e for e in doc["episodes"] if e["level"] == "container"]
    events = [e for e in doc["episodes"] if e["level"] == "event"]
    assert [f["title"] for f in films] == ["The Harbour Light", "Night Train North"]  # film 1's title from the viewing's page
    assert [f["film"]["masked"] for f in films] == [False, True] and films[1]["film"]["movienet_id"] == "tt0000001"
    assert films[0]["film"]["host"] == "archive.org" and (films[0]["start"], films[0]["end"]) == (P.local_unix(date, "14:01", TZ), P.local_unix(date, "14:09", TZ))
    assert events and all(e["parent"] in {f["id"] for f in films} for e in events)
    pd = [e for e in events if e["parent"] == films[0]["id"]]
    mn = [e for e in events if e["parent"] == films[1]["id"]]
    assert all(e.get("video", {}).get("keyframes") for e in pd) and not any("video" in e for e in mn)  # no film frames for MovieNet
    assert all((C.EXPORT / k["src"]).exists() for e in pd for k in e["video"]["keyframes"])
    assert pd[0]["emotion_momentary"] == {"valence": 4.0, "arousal": 3.0}  # (7, 7) and (4, 1) on 1-7 are (5, 5) and (3, 1) on 1-5
    assert pd[0]["film_position"]["start_s"] == 10 and pd[0]["film_position"]["end_s"] > 900  # the skip to 15:00
    assert [x["source"] for x in doc["labels"]] == ["mark", "asked", "asked"]
    assert "hr" in doc["signals"] and "motion" in doc["signals"] and doc["signals"]["hr"]["samples"][0][1] > 0
    # arousal per minute from the PPG (stand-in model: follows heart rate), each event's reaction and film card
    est = doc["emotion_est"]
    assert est["minutes"] >= 3 and all(1 <= a <= 5 for _, a, _ in est["samples"]) and est["accuracy"]["valence"]["plain"].startswith("at chance")
    assert est["ppg_channels"] and doc["processing"]["models"]["emotion"]
    hr_at = dict(doc["signals"]["hr"]["samples"])
    pairs = [(np.mean([v for t, v in hr_at.items() if u - 60 <= t < u]), a) for u, a, _ in est["samples"]]
    assert np.corrcoef(*zip(*pairs))[0, 1] > 0.5
    assert pd[0]["reaction"]["ratings"][0]["source"] == "mark" and pd[0]["reaction"]["heart_rate"]["peak"] >= pd[0]["reaction"]["heart_rate"]["mean"]
    assert "said" not in pd[0]["film_scene"] and pd[0]["film_scene"]["source"] == "screen"
    assert all(e["film_scene"]["source"] == "movienet" for e in mn if "film_scene" in e)
    assert isinstance(doc["mismatches"], list)
    # the Zoom recording's start from the four sync flashes (not the lightning); its sound-only file has the same start
    rec = {r["name"]: r for r in doc["processing"]["recordings"]["zoom"]}
    assert rec["zoom_recording.mp4"]["start_source"].startswith("Biosignal Live's sync flashes (4 of 4")
    assert abs(rec["zoom_recording.mp4"]["start"] - zoom0) < 0.15
    assert rec["audio_only.m4a"]["start_source"] == "same length as zoom_recording.mp4" and rec["audio_only.m4a"]["sound"] == "mixed"
    # where the film plays, and the masked copy of the Zoom recording
    region = json.loads((C.INTERIM / pid / date / "screen" / "region_zoom_recording.mp4_1.json").read_text())["value"]
    assert abs(region[0] - 80) <= 8 and abs(region[1] - 45) <= 8 and abs(region[2] - 160) <= 12 and abs(region[3] - 90) <= 12
    # only the Zoom recording's sound is cut out (no timestamp or thumbnail in it); nothing of the screen is kept
    zoom = json.loads((C.INTERIM / pid / date / "zoom" / "zoom_recording" / "zoom.json").read_text(encoding="utf-8"))
    assert zoom["parts"] == {"stamp": None, "face": None, "voice": "voice.mp3"} and not (C.INTERIM / pid / date / "masked").exists()
    assert any("own voice" in w for w in status["warnings"])  # no webcam: nothing is shown to them as their own words
    manifest = json.loads((C.EXPORT / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["participants"][0]["id"] == pid and manifest["participants"][0]["has_physio"] and manifest["reflect"]["awake_hours"] == [0, 24]
    # a second run reuses every cached step
    assert P.run(pid, date) == 0


def test_a_film_without_its_viewing_export_fails_with_a_readable_error(pilot_day):
    pid, date, _ = pilot_day
    for f in (C.RAW / pid / date / "viewing2").iterdir():
        f.unlink()
    assert P.run(pid, date) == 1
    status = json.loads((C.INTERIM / pid / date / "status.json").read_text(encoding="utf-8"))
    assert status["state"] == "failed" and "Film 2: no viewing export" in status["error"]


def test_sync_flashes_line_up_and_a_lone_flash_needs_a_nearby_guess():
    known = [1000.0, 1600.0, 1612.0, 2100.0]
    assert M.match_flashes([42.0, 300.0, 642.1, 654.0, 1142.0], known) == (958.0, 4)
    assert M.match_flashes([42.0, 77.0], known) is None  # one match each way: ambiguous
    assert M.match_flashes([42.0, 77.0], known, guess=960.0) == (958.0, 1)


def test_only_audible_parts_go_to_speech_to_text_and_made_up_lines_are_dropped(tmp_path, monkeypatch):
    x = np.zeros(M.RATE * 60, dtype=np.float32)
    x[M.RATE * 10:M.RATE * 12] = 0.3 * np.sin(np.arange(2 * M.RATE) / 3)  # someone speaks at 10-12 s and 40-41 s
    x[M.RATE * 40:M.RATE * 41] = 0.3 * np.sin(np.arange(M.RATE) / 3)
    db = M.levels(x)
    parts = M.voiced(db, C.SPEECH_ABOVE_FLOOR_DB)
    assert [(round(a, 1), round(b, 1)) for a, b in parts] == [(9.6, 12.4), (39.6, 41.4)]
    # the cut audio is 2.8 s + 1.5 s gap + 1.8 s; the model's times come back to the chunk's
    monkeypatch.setattr(AI, "transcribe", lambda wav: [{"t0": 0.4, "t1": 2.4, "text": "Oh no."}, {"t0": 3.5, "t1": 5.0, "text": "Wait, what?"}])
    st = P.Status(tmp_path / "status.json")
    segs = P.transcribe_voiced(x, db, tmp_path / "cut.wav", st)
    assert [(s["t0"], s["t1"]) for s in segs] == [(10.0, 12.0), (39.6, 40.3)]  # 3.5 s is in the gap: snapped to the part starting at 4.3
    made_up = [{"t0": 25, "t1": 27, "text": "I can hear you."}, {"t0": 10, "t1": 12, "text": "Thanks for watching!"},
               {"t0": 40, "t1": 41, "text": "Oh no."}]
    assert [s["text"] for s in P.clean_speech(segs + made_up, db)] == ["Oh no.", "Wait, what?"]  # silence, stock phrase, repeat


FONTS = [p for p in ("C:/Windows/Fonts/arial.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf",
                     "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf") if __import__("os").path.exists(p)]


def _esc(path: str) -> str:
    """A path inside an ffmpeg filter's option: its colons (a Windows drive) escaped."""
    return path.replace(":", chr(92) + ":")


@pytest.mark.skipif(not FONTS, reason="no font for ffmpeg's drawtext")
def test_zooms_timestamp_and_the_participants_thumbnail_are_found(tmp_path):
    # Zoom's layout with "Place video next to the shared screen": the shared screen (864x540) and, in a black strip on
    # the right, the participant's 16:9 thumbnail at the top; Zoom's timestamp (local time) in the bottom right corner.
    # Recording started 14:02:57.3 local, so the stamp turns 0.7 s into the file. A white mouse pointer crosses the stamp.
    start = P.local_unix("2026-12-11", "14:02:57", TZ) + 0.3
    stamp = tmp_path / "stamp.txt"  # drawtext's own escaping: a backslash before each colon of the time format
    stamp.write_text(f"%{{pts:gmtime:{start + TZ * 60:.1f}:%Y-%m-%d %H" + chr(92) + ":%M" + chr(92) + ":%S}", encoding="utf-8")
    graph = (f"[1][0]overlay=0:0[a];[a][2]overlay=864:0,"
             f"drawbox=x=750:y=505:w=8:h=14:color=white:t=fill:enable='between(t,20,21)',"
             f"drawtext=fontfile='{_esc(FONTS[0])}':textfile='{_esc(stamp.as_posix())}':fontsize=17:fontcolor=white:box=1:boxcolor=black:boxborderw=6:"
             f"x=w-tw-10:y=h-th-12")
    script = tmp_path / "graph.txt"
    script.write_text(graph, encoding="utf-8")
    src = tmp_path / "zoom.mp4"
    _ffmpeg("-f", "lavfi", "-i", "testsrc2=s=864x540:r=25:d=40", "-f", "lavfi", "-i", "color=black:s=960x540:r=25:d=40",
            "-f", "lavfi", "-i", "mandelbrot=s=96x54:r=25", "-f", "lavfi", "-i", "sine=f=300:d=40", "-/filter_complex", str(script),
            "-t", "40", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", str(src))
    info = M.probe(src)
    assert M.zoom_tile(src, info["video"], info["duration_s"]) == [864, 0, 96, 54]
    reads = M.read_stamp(src, info["video"], 1.0, 16, 2026) + M.read_stamp(src, info["video"], 15.0, 16, 2026)
    assert len(reads) >= 20 and reads[0][1].startswith("2026-12-11 14:02:5")
    starts = [P.local_unix(v[:10], v[11:], TZ) - t for t, v in reads]
    assert max(abs(s - start) for s in starts) < 0.1
    assert M.read_stamp(src, info["video"], 1.0, 16, 2025) == []  # the year must match
    # a recording without a stamp or a thumbnail
    plain = tmp_path / "plain.mp4"
    _ffmpeg("-f", "lavfi", "-i", "testsrc2=s=960x540:r=25:d=15", "-c:v", "libx264", "-preset", "ultrafast", str(plain))
    assert M.read_stamp(plain, [960, 540], 1.0, 13, 2026) == [] and M.zoom_tile(plain, [960, 540], 15) is None
    assert len(Z.check(plain, tmp_path / "plain", 2026, TZ)["problems"]) == 3  # no timestamp, no thumbnail, no sound

    # pilot/zoom.py: the layout and the start, then the three parts cut out in one pass
    doc = Z.check(src, tmp_path / "cut", 2026, TZ, save_layout=tmp_path / "layout.json")
    assert doc["tile"] == [864, 0, 96, 54] and doc["name_box"] == [0, 44, 48, 10] and abs(doc["start"] - start) < 0.1
    sx, sy, sw, sh = doc["stamp"]
    assert 700 <= sx and 486 <= sy and sx + sw <= 960 and sy + sh <= 540 and doc["problems"] == []
    assert (tmp_path / "cut" / "preview.jpg").exists()
    parts = Z.cut(src, tmp_path / "cut", doc)
    assert M.probe(Path(parts["face"]))["video"] == [96, 54] and M.probe(Path(parts["stamp"]))["video"] == [sw, sh]
    voice = M.probe(Path(parts["voice"]))
    assert voice["audio"] and not voice["video"] and abs(voice["duration_s"] - 40) < 0.5
    # the strip alone still reads, and the face has the name's corner blacked out
    again = M.read_stamp(Path(parts["stamp"]), [sw, sh], 1.0, 16, 2026, box=[0, 0, sw, sh])
    assert [v for _, v in again[:3]] == [v for _, v in reads[:3]]
    face = M._grey(Path(parts["face"]), 5, 0, [0, 0, 96, 54])[0]
    assert face[46:, :46].max() < 20 and face[:40].std() > 10
    # a participant's layout file fixes the boxes
    fixed = Z.check(src, tmp_path / "cut2", 2026, TZ, layout_file=tmp_path / "layout.json")
    assert fixed["layout_source"] == "layout file layout.json" and fixed["tile"] == doc["tile"] and fixed["stamp"] == doc["stamp"]


# ---------------------------------------------------------------- baseline survey (pilot/survey.py)

def _dummy_survey():
    import importlib.util
    spec = importlib.util.spec_from_file_location("make_dummy_survey", Path(__file__).parents[1] / "tools" / "make_dummy_survey.py")
    mk = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mk)
    return mk


def _survey(tmp_path, name="survey.csv", **kw):
    import csv as _csv
    f = tmp_path / name
    with f.open("w", newline="", encoding="utf-8-sig") as fh:
        _csv.writer(fh).writerows(_dummy_survey().build(["JAD", "P02", "P03"], **kw))
    return f


def test_a_qualtrics_export_becomes_scored_profiles(tmp_path, monkeypatch):
    from pilot import survey as S
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    res = S.read(_survey(tmp_path))
    assert res["responses"] == 5 and [p["pid"] for p in res["participants"]] == ["JAD", "P02", "P03"]
    assert any("preview" in s for s in res["skipped"]) and any("older response of JAD" in s for s in res["skipped"])
    assert res["ignored_columns"] == ["first_session", "film_title", "film_seen", "film_recall", "genre_liking"]
    assert res["problems"] == ["IRI Fantasy subscale answers were coded 1 to 5; read as 0 to 4"]
    assert res["time_zone"] == "America/Denver"
    jad = res["participants"][0]
    assert jad["problems"] == ["Answers coded as numbers (caffeine 3h, exercise 1h, watch wrist, view context): "
                               "upload the choice-text export too to read them"]
    b = jad["baseline"]
    tipi, erq, iri = b["items"]["TIPI"], b["items"]["ERQ"], b["items"]["IRI Fantasy subscale"]
    assert b["personality"]["extraversion"] == pytest.approx((tipi[0] + 8 - tipi[5]) / 2, abs=0.01)
    assert b["personality"]["emotional_stability"] == pytest.approx((8 - tipi[3] + tipi[8]) / 2, abs=0.01)
    assert b["emotion_regulation"]["suppression"] == pytest.approx((erq[1] + erq[3] + erq[5] + erq[8]) / 4, abs=0.01)
    assert b["immersion"]["fantasy"] == pytest.approx((iri[0] + iri[1] + 4 - iri[2] + 4 - iri[3] + iri[4] + iri[5] + iri[6]) / 7, abs=0.01)
    assert all(0 <= x <= 4 for x in iri)
    assert b["avoid_topics"] == ["My grandfather's illness"]
    assert res["participants"][1]["baseline"]["avoid_topics"] == []  # "N/A"
    assert res["participants"][2]["baseline"]["avoid_topics"] == ["work stress", "my last relationship"]
    assert set(b["state"]) == {"sleep_hours", "mood"} and b["state"]["mood"]["scale"] == "1 to 9 (SAM)"  # numbers only
    assert set(jad["traits"]) == {"extraversion", "agreeableness", "conscientiousness", "emotional_stability", "openness",
                                  "reappraisal", "suppression", "fantasy"}

    # the same answers exported as choice text read the same, and the yes/no answers can be read
    text = S.read(_survey(tmp_path, "text.csv", text=True))
    assert [p["baseline"]["items"] for p in text["participants"]] == [p["baseline"]["items"] for p in res["participants"]]
    assert text["problems"] == [] and text["participants"][0]["problems"] == []
    st = text["participants"][0]["baseline"]["state"]
    assert st["view_context"] == "Alone" and st["exercise_1h"] is False and st["caffeine_3h"] in (True, False)

    # BFI-10 instead of TIPI, with its own keys
    bfi = S.read(_survey(tmp_path, "bfi.csv", bfi=True))["participants"][0]["baseline"]
    it = bfi["items"]["BFI-10"]
    assert bfi["personality"]["instrument"] == "BFI-10"
    assert bfi["personality"]["neuroticism"] == pytest.approx((6 - it[3] + it[8]) / 2, abs=0.01)
    assert bfi["personality"]["openness"] == pytest.approx((6 - it[4] + it[9]) / 2, abs=0.01)


def test_both_qualtrics_zips_are_read_together_and_checked_against_each_other(tmp_path, monkeypatch):
    from pilot import survey as S
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    values, labels = _dummy_survey().write_zips(tmp_path / "zips", ["JAD", "P02", "P03"])
    one = S.read(labels)  # the numbers alone
    both = S.read([labels, values])  # in either order: the choice text is read
    assert both["files"][0] == values.name and both["problems"] == []
    for a, b in zip(one["participants"], both["participants"]):
        assert a["traits"] == b["traits"] and b["problems"] == []  # the two exports agree
        assert b["baseline"]["state"]["watch_wrist"] in ("Left", "Right") and "sleep_hours" in b["baseline"]["state"]
    # an IRI coded 1 to 5 with no 1 or 5 answered (as in a single real response) is still shifted
    assert S._coding_shift([2.0, 4.0, 4.0], 0, 4) == -1 and S._coding_shift([0.0, 2.0], 0, 4) == 0


def test_survey_profiles_keep_the_researchers_notes_and_match_existing_ids(tmp_path, monkeypatch):
    from pilot import survey as S
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    prof = C.EXPORT / "profiles"
    prof.mkdir(parents=True)
    (prof / "p02.json").write_text(json.dumps({"summary": "quiet, dislikes horror"}), encoding="utf-8")
    res = S.read(_survey(tmp_path))
    p02 = next(p for p in res["participants"] if p["pid"] == "p02")
    assert p02["existing"] and "existing profile p02" in p02["problems"][0]
    assert S.write(res) == ["JAD", "p02", "P03"]
    doc = json.loads((prof / "p02.json").read_text(encoding="utf-8"))
    assert doc["summary"] == "quiet, dislikes horror" and doc["baseline"]["personality"]["instrument"] == "TIPI"
    assert doc["baseline"]["state"]["mood"]["valence"] is not None
    assert doc["traits"]["suppression"] == doc["baseline"]["emotion_regulation"]["suppression"]
    assert sorted(x.name for x in prof.iterdir()) == ["JAD.json", "P03.json", "p02.json"]


def test_survey_items_worded_differently_can_be_named_in_a_column_map(tmp_path, monkeypatch):
    from pilot import survey as S
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    f = tmp_path / "plain.csv"
    f.write_text("ResponseId,Participant,A1,A2,Feel\nR_1,JAD,5,3,Exams\n", encoding="utf-8")
    res = S.read(f)
    assert "No participant ID column found" in res["problems"][-1] and res["participants"] == []
    res = S.read(f, {"pid": "Participant", "tipi_1": "A1", "tipi_6": "A2", "headspace": "Feel"})
    p = res["participants"][0]
    assert p["baseline"]["personality"]["extraversion"] == 5.0  # (5 + 8 - 3) / 2
    assert p["baseline"]["personality"]["openness"] is None
    assert p["baseline"]["life_context"] == {"headspace": "Exams"}
    assert any("No ERQ answers" in x for x in p["problems"]) and any("openness: 2 of 2 items unanswered" in x for x in p["problems"])


# ------------------------------------------------------------------ the film itself: its own video, or MovieNet

def _movienet(folder: Path, imdb_id: str = "tt0000001") -> Path:
    """MovieNet's files for one film, named as MovieNet names them (meta and annotation both after the IMDb ID)."""
    (folder / "meta").mkdir(parents=True, exist_ok=True)
    (folder / "annotation").mkdir(parents=True, exist_ok=True)
    (folder / "meta" / f"{imdb_id}.json").write_text(json.dumps({
        "imdb_id": imdb_id, "title": "Night Train North (2008)", "genres": ["Thriller"], "director": [{"id": "nm1", "name": "A. Director"}],
        "cast": [{"id": "nm10", "name": "Ann Actor", "character": "Mara"}, {"id": "nm11", "name": "Bo Actor", "character": "The conductor"}],
        "overview": "A woman searches a night train for her missing brother.", "version": [{"runtime": "98 min", "description": ""}]}), encoding="utf-8")
    (folder / "annotation" / f"{imdb_id}.json").write_text(json.dumps({
        "imdb_id": imdb_id, "cast": [{"shot_idx": 0, "pid": "nm10"}, {"shot_idx": 5, "pid": "nm10"}, {"shot_idx": 5, "pid": "nm11"}],
        "scene": [{"frame": [0, 4800], "place_tag": "train", "action_tag": "walk"}],
        "story": [{"shot": [0, 2], "duration": [0, 200], "description": "Mara boards the train and finds her brother's empty seat."},
                  {"shot": [3, 6], "duration": [200, 460], "description": "The conductor denies her brother was ever on board."}]}), encoding="utf-8")
    (folder / f"{imdb_id}.srt").write_text("1\n00:01:00,000 --> 00:01:03,000\nWhere is he?\n\n2\n00:04:10,500 --> 00:04:13,000\n"
                                            "<i>Nobody by that name.</i>\n", encoding="utf-8")
    (folder / "video_info.json").write_text(json.dumps({imdb_id: {"fps": 24.0}}), encoding="utf-8")
    return folder


def test_movienet_files_are_recognised_by_what_they_hold_and_read_into_a_film_card(tmp_path):
    from pilot import movienet as MN
    src = _movienet(tmp_path / "mn")
    with zipfile.ZipFile(tmp_path / "upload.zip", "w") as z:
        for p in src.rglob("*"):
            if p.is_file():
                z.write(p, p.relative_to(src))
    files = MN.gather([tmp_path / "upload.zip"], tmp_path / "unzipped")
    assert set(files) == {"meta", "annotation", "subtitle", "video_info"}
    assert MN.find_local(src, "tt0000001").keys() == files.keys() and MN.find_local(src, "tt9999999") == {"video_info": src / "video_info.json"}
    c = MN.card(files)
    assert (c["title"], c["year"], c["runtime_min"], c["problems"]) == ("Night Train North", 2008, 98, [])
    assert [x["characters"] for x in c["story"]] == [["Mara"], ["Mara", "The conductor"]]
    assert [x["text"] for x in c["subtitles"]] == ["Where is he?", "Nobody by that name."]  # from the .srt, tags removed
    assert c["scenes"] == [{"start_s": 0.0, "end_s": 200.0, "place": "train", "action": "walk"}]  # frames at 24 fps
    got = MN.at(c, 190, 230)
    assert len(got["story"]) == 2 and [x["text"] for x in got["subtitles"]] == []
    assert MN.at(c, 190, 230, offset_s=60)["subtitles"][0]["text"] == "Nobody by that name."  # MovieNet's copy runs 60 s later


def test_film_positions_follow_pauses_and_skips():
    from pilot import film as F
    clock = [(t, 10 + t, True) for t in range(0, 60)] + [(t, 70, False) for t in range(60, 90)] + [(t, 900 + t - 90, True) for t in range(90, 120)]
    segs = F.play_segments(clock, 0, 120)
    assert segs == [(0, 60, 10), (90, 120, 900)]
    assert F.position_ranges(segs, 50, 100) == [(60, 70), (900, 910)]
    placed = F.to_clock(segs, [{"start_s": 20, "end_s": 22, "text": "a"}, {"start_s": 905, "end_s": 907, "text": "b"},
                               {"start_s": 500, "end_s": 501, "text": "never played"}])
    assert [(x["t0"], x["text"]) for x in placed] == [(10, "a"), (95, "b")]


def test_a_public_domain_films_own_video_and_a_copyrighted_films_movienet_data_are_used(pilot_day, tmp_path, monkeypatch):
    pid, date, _ = pilot_day
    raw = C.RAW / pid / date
    (raw / "film1").mkdir()
    # film 1's own video: positions 10 to 1300 s play during the viewing (it skips to 15:00)
    _ffmpeg("-f", "lavfi", "-i", "testsrc=s=160x90:r=2:d=1300", "-f", "lavfi", "-i", "sine=f=300:d=1300",
            "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(raw / "film1" / "harbour_light.mp4"))
    # film 2's MovieNet data is not uploaded: it is found by its ID in the local MovieNet copy
    monkeypatch.setattr(C, "MOVIENET_DIR", _movienet(tmp_path / "movienet_copy"))
    form = json.loads((raw / "day.json").read_text(encoding="utf-8"))
    form["films"][1]["title"] = ""  # taken from MovieNet
    (raw / "day.json").write_text(json.dumps(form), encoding="utf-8")
    assert P.run(pid, date) == 0
    status = json.loads((C.INTERIM / pid / date / "status.json").read_text(encoding="utf-8"))
    steps = {s["id"]: s for s in status["steps"]}
    assert steps["screen"]["state"] == "skipped" and "own video" in steps["screen"]["detail"]  # nothing taken from the shared screen
    assert "harbour_light.mp4" in steps["check"]["detail"] and "MovieNet tt0000001" in steps["check"]["detail"]
    assert "from MovieNet's subtitles" in steps["speech"]["detail"]
    interim = C.INTERIM / pid / date
    assert not (interim / "screen").exists() or not list((interim / "screen").glob("region_*"))
    assert len(list((interim / "frames" / "film").glob("1_*/frames.json"))) == 2  # one per stretch played (before and after the skip)
    assert list((interim / "speech").glob("film1_*.json"))
    doc = json.loads((C.EXPORT / "days" / pid / f"{date}.json").read_text(encoding="utf-8"))
    films = [e for e in doc["episodes"] if e["level"] == "container"]
    events = [e for e in doc["episodes"] if e["level"] == "event"]
    assert films[0]["film"]["video_file"] == "harbour_light.mp4"
    assert films[1]["title"] == "Night Train North" and films[1]["film"]["genres"] == ["Thriller"]
    assert films[1]["film"]["characters"][0] == {"name": "Mara", "actor": "Ann Actor"}
    pd = [e for e in events if e["parent"] == films[0]["id"]]
    mn = [e for e in events if e["parent"] == films[1]["id"]]
    assert all(e["video"]["keyframes"] for e in pd) and all((C.EXPORT / k["src"]).exists() for e in pd for k in e["video"]["keyframes"])
    assert mn and not any("video" in e for e in mn)  # still no frames of the copyrighted film
    assert any(e.get("film_scene", {}).get("characters") for e in mn)
    assert "Mara boards the train and finds her brother's empty seat." in mn[0]["film_scene"]["story"]
    # the events prompt saw the synopsis as STORY lines, each paragraph once
    lines = P.film_lines(next(f for f in P.read_viewings(form, pid, raw, interim, P.Status(tmp_path / "s.json")) if f["index"] == 2),
                         {"film": [], "you": [], "heard": []}, {"screen": [], "face": []}, {}, [])
    story = [x for x in lines if "STORY" in x]
    assert len(story) == 2 and "(characters: Mara, The conductor)" in story[1]


def test_answers_given_in_the_app_score_like_an_export(tmp_path, monkeypatch):
    from pilot import survey as S
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    exp = S.read(_survey(tmp_path, "text.csv", text=True))["participants"][0]
    items = exp["baseline"]["items"]
    answers = {f"tipi_{i}": v for i, v in enumerate(items["TIPI"], 1)}
    answers |= {f"erq_{i}": v for i, v in enumerate(items["ERQ"], 1)}
    answers |= {f"iri_fs_{i}": v for i, v in enumerate(items["IRI Fantasy subscale"], 1)}
    answers |= {**exp["baseline"]["life_context"], "sam_valence": 6, "sam_arousal": 4, "sleep_hours": 7, "caffeine_3h": "Yes",
                "exercise_1h": "No", "watch_wrist": "Left", "view_context": "Alone"}
    res = S.from_answers("JAD", answers)
    got = res["participants"][0]
    assert got["traits"] == exp["traits"] and got["problems"] == []
    assert got["baseline"]["avoid_topics"] == exp["baseline"]["avoid_topics"]
    assert got["baseline"]["state"] == {"sleep_hours": 7.0, "caffeine_3h": True, "exercise_1h": False, "watch_wrist": "Left",
                                        "view_context": "Alone", "mood": {"valence": 6.0, "arousal": 4.0, "scale": "1 to 9 (SAM)"}}
    assert S.write(res) == ["JAD"]
    assert json.loads((tmp_path / "datasets" / "pilot" / "profiles" / "JAD.json").read_text())["baseline"]["source"]["file"] == "in-app questionnaire"


def test_an_upload_is_timed_from_its_first_films_night_and_keeps_a_film_past_midnight(tmp_path):
    """The upload's date is only its name: the clock starts at the local midnight before its first film, a typed recording
    start lands on the night nearest the films, and a film that runs past midnight keeps its heart rate."""
    night = P.local_unix("2026-12-12", "00:00", TZ)
    films = [{"start_unix": night + 23 * 3600 + 30 * 60, "end_unix": night + 25 * 3600 + 10 * 60, "viewing": {"recordings": [str(tmp_path / "rec")]}}]
    assert P.anchor(films, "2026-12-11", TZ) == night  # named 12-11, watched on the night of 12-12
    assert P.anchor([], "2026-12-11", TZ) == P.local_unix("2026-12-11", "00:00", TZ)
    assert P.typed_start("23:25", night, films, TZ) == night + 23 * 3600 + 25 * 60
    assert P.typed_start("00:40", night, films, TZ) == night + 86400 + 40 * 60  # after midnight: the next day
    (tmp_path / "rec").mkdir()
    t = np.arange(films[0]["start_unix"], films[0]["end_unix"], 1)
    (tmp_path / "rec" / "hr.csv").write_text("t,bpm\n" + "".join(f"{int(x * 1000)},70\n" for x in t), encoding="utf-8")

    class St:
        warnings: list = []

        def warn(self, m):
            self.warnings.append(m)
    st = St()
    hr = P.watch_signals(films, tmp_path / "raw", night, st)["hr"]["samples"]
    assert not st.warnings
    assert hr[0][0] < night + 86400 < hr[-1][0] and hr[-1][0] > night + 25 * 3600  # the part after midnight is kept


def test_heart_rate_only_redoes_the_body_and_keeps_the_moments_without_openai(pilot_day):
    """"Redo heart rate only": needs a full run first; then the moments stay as they were even when the event model's input
    (which holds heart rate) changed, and any call to OpenAI is an error."""
    pid, date, _ = pilot_day
    assert P.run(pid, date, only="body") == 1
    status = json.loads((C.INTERIM / pid / date / "status.json").read_text(encoding="utf-8"))
    assert "Save and process" in status["error"]
    assert P.run(pid, date) == 0
    before = json.loads((C.EXPORT / "days" / pid / f"{date}.json").read_text(encoding="utf-8"))
    interim = C.INTERIM / pid / date
    for f in interim.glob("events_*.json"):  # as if the heart rate in the lines had changed
        d = json.loads(f.read_text(encoding="utf-8"))
        d["key"] = "stale"
        f.write_text(json.dumps(d), encoding="utf-8")
    called = []
    real = AI.ask_json
    AI.ask_json = lambda *a, **k: called.append(a) or real(*a, **k)
    try:
        assert P.run(pid, date, only="body") == 0
    finally:
        AI.ask_json = real
    status = json.loads((interim / "status.json").read_text(encoding="utf-8"))
    assert status["mode"] == "body" and status["result"]["only"] == "body" and not called and AI.BLOCKED is None
    assert next(s for s in status["steps"] if s["id"] == "events")["detail"].startswith("kept from the last run")
    after = json.loads((C.EXPORT / "days" / pid / f"{date}.json").read_text(encoding="utf-8"))
    ids = lambda doc: [(e["id"], e["start"], e["end"], e["title"]) for e in doc["episodes"]]  # noqa: E731
    assert ids(after) == ids(before) and after["signals"]["hr"] == before["signals"]["hr"]
    assert after["processing"]["recordings"] == before["processing"]["recordings"]
    # with the events gone, it says so instead of asking OpenAI again
    for f in interim.glob("events_*.json"):
        f.unlink()
    assert P.run(pid, date, only="body") == 1
    assert "Save and process again" in json.loads((interim / "status.json").read_text(encoding="utf-8"))["error"]


def test_zoom_transcripts_are_read_with_their_speakers(tmp_path):
    from pilot import transcript as T
    txt = tmp_path / "transcript.txt"
    txt.write_text("﻿[Pat Nine] 23:59:50\nWait, who is that?\n\n[Ana Other] 23:59:58\nHer sister, I think.\nShe was at the party.\n\n"
                   "[Pat Nine] 00:00:20\nOh no.\n", encoding="utf-8")
    p = T.parse(txt)
    assert p["format"] == "zoom-txt" and [x["who"] for x in p["lines"]] == ["Pat Nine", "Ana Other", "Pat Nine"]
    assert p["lines"][1]["text"] == "Her sister, I think. She was at the party." and p["lines"][2]["a"] == 86400 + 20  # past midnight
    day0 = P.local_unix("2026-12-11", "00:00", TZ)
    lines = T.to_unix(p, day0, (day0 + 86400 - 600, day0 + 86400 + 600))
    assert lines[0]["t0"] == day0 + 86390 and lines[0]["t1"] <= lines[1]["t0"]
    assert T.guess_self(["Ana Other", "Pat Nine"], "PAT") == "Pat Nine" and T.guess_self(["Ana Other"], "P09") is None
    assert T.shown(lines, "Pat Nine", lines[0]["t0"] + 3) and not T.shown(lines, "Pat Nine", lines[1]["t0"] + 1)
    vtt = tmp_path / "call.vtt"
    vtt.write_text("WEBVTT\n\n1\n00:00:01.500 --> 00:00:03.000\nPat Nine: Wait, who is that?\n\n2\n00:00:04.000 --> 00:00:06.000\n"
                   "<v Ana Other>Her sister.</v>\n\n3\n00:00:06.000 --> 00:00:07.000\nI think.\n", encoding="utf-8")
    q = T.parse(vtt)
    assert q["format"] == "vtt" and [(x["who"], x["text"]) for x in q["lines"]] == [("Pat Nine", "Wait, who is that?"), ("Ana Other", "Her sister."), ("Ana Other", "I think.")]
    assert T.to_unix(q, day0, rec_start=1000.0)[1]["t0"] == 1004.0 and T.to_unix(q, day0) == []
    assert T.inspect(txt, "pat")["self_guess"] == "Pat Nine"


def test_a_group_call_uses_its_transcript_and_a_recording_from_another_upload(pilot_day):
    """A call of three recorded under another participant's upload: the transcript tells the participant's words from
    the others', the recording is not sent to speech-to-text, and the moments carry what the others said."""
    pid, date, zoom0 = pilot_day
    raw = C.RAW / pid / date
    other = C.RAW / "P07" / date / "zoom"
    other.mkdir(parents=True)
    for f in (raw / "zoom").iterdir():
        f.rename(other / f.name)
    (raw / "transcript").mkdir()
    (raw / "transcript" / "transcript.txt").write_text(
        "[Pat Nine] 14:02:10\nWait, is that the lighthouse keeper?\n\n[Ana Other] 14:02:20\nYes, he was in the first scene.\n\n"
        "[Bo Third] 14:03:05\nThis part always scares me.\n\n[Pat Nine] 14:06:00\nI did not see that coming.\n", encoding="utf-8")
    form = json.loads((raw / "day.json").read_text(encoding="utf-8"))
    form["recordings"] = {"zoom/zoom_recording.mp4": {"sound": "mixed", "group": 3, "self_name": "pat nine", "start": "13:58:00"},
                          "zoom/audio_only.m4a": {"sound": "mixed"}}
    form["shared"] = [{"kind": "zoom", "from": f"P07/{date}", "name": n} for n in ("zoom_recording.mp4", "audio_only.m4a")]
    (raw / "day.json").write_text(json.dumps(form), encoding="utf-8")
    sent = []
    real = AI.transcribe
    AI.transcribe = lambda wav: sent.append(wav) or real(wav)
    try:
        assert P.run(pid, date) == 0
    finally:
        AI.transcribe = real
    assert not sent  # the transcript covers the call: nothing of it goes to speech-to-text
    status = json.loads((C.INTERIM / pid / date / "status.json").read_text(encoding="utf-8"))
    steps = {s["id"]: s["detail"] for s in status["steps"]}
    assert "a call of 3 people, transcript of 4 lines (Pat Nine is the participant)" in steps["check"]
    assert steps["speech"].startswith("2 lines from the participant") and "2 from the others in the call" in steps["speech"]
    doc = json.loads((C.EXPORT / "days" / pid / f"{date}.json").read_text(encoding="utf-8"))
    rec = {r["name"]: r for r in doc["processing"]["recordings"]["zoom"]}
    assert rec["zoom_recording.mp4"]["shared_from"] == f"P07/{date}" and rec["zoom_recording.mp4"]["group"] == 3
    assert rec["zoom_recording.mp4"]["start_source"] == "entered on the upload page"
    assert doc["processing"]["call"] == {"people": 3, "participant_in_zoom": True, "transcripts": ["transcript.txt"], "lines": 4, "others_lines": 2}
    film1 = next(e for e in doc["episodes"] if e["level"] == "container")
    assert film1["film"]["watched_with"] == {"people": 3, "others": ["Ana", "Bo"]}
    events = [e for e in doc["episodes"] if e["level"] == "event" and e["parent"] == film1["id"]]
    rx = [e["reaction"] for e in events if "others_said" in e.get("reaction", {})]
    assert rx and {x["who"] for r in rx for x in r["others_said"]} <= {"Ana", "Bo"}
    assert not any("scares" in x["text"] for e in events for x in e.get("reaction", {}).get("said", []))  # never as their words
    said = [x for e in events for x in (e.get("audio") or {}).get("transcript", [])]
    assert {x["speaker"] for x in said} <= {"You", "Ana", "Bo"} and any(x["speaker"] == "You" for x in said)
    # the event model was told who they watched with
    cache = json.loads((C.INTERIM / pid / date / "events_1.json").read_text(encoding="utf-8"))
    assert cache["value"]  # (the canned answer)
    lines = P.film_lines(P.read_viewings(form, pid, raw, C.INTERIM / pid / date, P.Status(C.INTERIM / pid / date / "s.json"))[0],
                         {"you": [], "film": [], "heard": [], "others": [{"t0": film1["start"] + 70, "t1": film1["start"] + 72, "text": "Look!", "who": "Ana"}]},
                         {"screen": [], "face": []}, {}, [])
    assert any("OTHERS Ana: Look!" in x for x in lines)
