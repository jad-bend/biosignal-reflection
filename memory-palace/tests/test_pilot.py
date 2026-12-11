"""Pilot day processing (pilot/): watch files, labels, start times, events, and one whole day end to end on small
generated recordings, with the OpenAI calls replaced by canned answers (nothing is sent)."""

from __future__ import annotations

import gzip
import json
import subprocess
from datetime import datetime, timezone

import numpy as np
import pytest

from pilot import config as C
from pilot import labels as L
from pilot import media as M
from pilot import openai_api as AI
from pilot import process as P
from pilot import watch as W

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


def test_labels_read_clock_unix_iso_and_film_relative_times(tmp_path):
    day = "2026-12-08"
    f1 = P.local_unix(day, "14:00", TZ)
    (tmp_path / "a.csv").write_text("time,Valence,Arousal\n14:05,4,2\n14:06:30,2,5\nbad,1,1\n", encoding="utf-8")
    (tmp_path / "b.csv").write_text(f"timestamp;v;a;intensity\n{int((f1 + 60) * 1000)};3;3;7\n", encoding="utf-8")
    (tmp_path / "c.json").write_text(json.dumps({"labels": [{"film": 2, "t_film": "1:30", "valence": 5, "arousal": 1}]}), encoding="utf-8")
    (tmp_path / "d.csv").write_text("when,score\n1,2\n", encoding="utf-8")
    labs, problems = L.read(sorted(tmp_path.iterdir()), day, TZ, [f1, f1 + 7200])
    assert [x["t"] for x in labs] == [f1 + 60, f1 + 300, f1 + 390, f1 + 7290]
    assert labs[0]["extra"] == {"intensity": 7} and labs[1] == {"t": f1 + 300, "valence": 4, "arousal": 2}
    assert any("a.csv: 1 of 3 rows skipped" in p for p in problems) and any("d.csv: no time column" in p for p in problems)
    assert L.to_five(9, 1, 9) == 5 and L.to_five(5, 1, 9) == 3 and L.to_five(1, 1, 7) == 1


def test_recording_start_from_zoom_and_obs_file_names():
    assert M.start_from_name("GMT20261211-190312_Recording_1920x1080.mp4", TZ) == datetime(2026, 12, 11, 19, 3, 12, tzinfo=timezone.utc).timestamp()
    assert M.start_from_name("2026-12-11 14-03-12.mkv", TZ) == P.local_unix("2026-12-11", "14:03:12", TZ)
    assert M.start_from_name("webcam_20261211_140312.mp4", TZ) == P.local_unix("2026-12-11", "14:03:12", TZ)
    assert M.start_from_name("video1191426375.mp4", TZ) is None


def test_events_are_kept_in_the_film_ordered_apart_and_at_least_four_minutes():
    ev = lambda a, b: {"start": a, "end": b, "title": "x", "summary": "", "why": ""}  # noqa: E731
    out = P.tidy_events([ev("10:00", "11:00"), ev("2:00", "9:00"), ev("8:30", "30:00"), ev("x", "1:00"), ev("88:00", "95:00")], 90 * 60)
    spans = [(e["start_s"], e["end_s"]) for e in out]
    assert spans[0] == (120, 540)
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


@pytest.fixture
def pilot_day(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "RAW", tmp_path / "raw")
    monkeypatch.setattr(C, "INTERIM", tmp_path / "interim")
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    monkeypatch.setattr(AI, "FAKE", True)
    pid, date = "P09", "2026-12-11"
    raw = C.RAW / pid / date
    for k in C.KINDS:
        (raw / k).mkdir(parents=True)
    # Zoom: a still grey screen with the "film" (changing noise) in a 160x90 box at (80, 45); 18 min from 14:00 local
    _ffmpeg("-f", "lavfi", "-i", "color=gray:s=320x180:r=2:d=1080", "-f", "lavfi", "-i", "testsrc=s=160x90:r=2:d=1080",
            "-f", "lavfi", "-i", "sine=f=440:d=1080", "-filter_complex", "[1]noise=alls=90:allf=t[f];[0][f]overlay=80:45",
            "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(raw / "zoom" / "GMT20261211-190000_Recording.mp4"))
    # webcam: no time in the name; the researcher entered 14:00:30
    _ffmpeg("-f", "lavfi", "-i", "testsrc=s=160x120:r=2:d=1000", "-f", "lavfi", "-i", "sine=f=220:d=1000", "-c:v", "libx264",
            "-preset", "ultrafast", "-c:a", "aac", "-shortest", str(raw / "webcam" / "video1191426375.mp4"))
    start = int(P.local_unix(date, "13:55", TZ))
    (raw / "watch" / f"hr_{date}_13.csv").write_text("t,bpm,status\n" + "".join(
        f"{(start + i) * 1000},{70 + 10 * np.sin(i / 120):.1f},3\n" for i in range(25 * 60)), encoding="utf-8")
    (raw / "labels" / "labels.csv").write_text("time,valence,arousal\n14:03,7,9\n14:05,6,8\n14:12,2,8\n", encoding="utf-8")
    form = {"version": 1, "participant": pid, "date": date, "tz_offset_min": TZ, "label_scale": {"min": 1, "max": 9},
            "films": [{"title": "The Harbour Light", "year": "1934", "source": "public-domain", "start": "14:01", "end": "14:09"},
                      {"title": "Night Train North", "year": "2008", "source": "movienet", "movienet_id": "tt0000001",
                       "start": "14:10", "end": "14:17", "notes": "A thriller on a night train."}],
            "recordings": {"webcam/video1191426375.mp4": {"start": "14:00:30"}}}
    (raw / "day.json").write_text(json.dumps(form), encoding="utf-8")
    return pid, date


def test_a_whole_day_is_processed_into_film_events(pilot_day):
    pid, date = pilot_day
    assert P.run(pid, date) == 0
    status = json.loads((C.INTERIM / pid / date / "status.json").read_text(encoding="utf-8"))
    assert status["state"] == "done" and all(s["state"] == "done" for s in status["steps"]), status
    doc = json.loads((C.EXPORT / "days" / pid / f"{date}.json").read_text(encoding="utf-8"))
    films = [e for e in doc["episodes"] if e["level"] == "container"]
    events = [e for e in doc["episodes"] if e["level"] == "event"]
    assert [f["film"]["masked"] for f in films] == [False, True] and films[1]["film"]["movienet_id"] == "tt0000001"
    assert events and all(e["parent"] in {f["id"] for f in films} for e in events)
    assert all(e["end"] - e["start"] >= C.EVENT_MIN_S for e in events)
    pd = [e for e in events if e["parent"] == films[0]["id"]]
    mn = [e for e in events if e["parent"] == films[1]["id"]]
    assert all(e.get("video", {}).get("keyframes") for e in pd) and not any("video" in e for e in mn)  # no film frames for MovieNet
    assert all((C.EXPORT / k["src"]).exists() for e in pd for k in e["video"]["keyframes"])
    assert pd[0]["emotion_momentary"] == {"valence": 3.75, "arousal": 4.75}  # (7, 6) and (9, 8) on 1-9 are (4, 3.5) and (5, 4.5) on 1-5
    assert "hr" in doc["signals"] and doc["signals"]["hr"]["samples"][0][1] > 0
    # where the film plays, and the masked copy of the Zoom recording
    region = json.loads((C.INTERIM / pid / date / "screen" / "region_GMT20261211-190000_Recording.mp4_1.json").read_text())["value"]
    assert abs(region[0] - 80) <= 8 and abs(region[1] - 45) <= 8 and abs(region[2] - 160) <= 12 and abs(region[3] - 90) <= 12
    assert (C.INTERIM / pid / date / "masked" / "GMT20261211-190000_Recording_masked.mp4").exists()
    # start times: Zoom from its name, webcam as entered
    rec = doc["processing"]["recordings"]
    assert rec["zoom"][0]["start_source"] == "file name" and rec["webcam"][0]["start_source"] == "entered on the upload page"
    manifest = json.loads((C.EXPORT / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["participants"][0]["id"] == pid and manifest["participants"][0]["has_physio"] and manifest["reflect"] == C.REFLECT
    # a second run reuses every cached step
    assert P.run(pid, date) == 0


def test_a_day_without_films_fails_with_a_readable_error(pilot_day):
    pid, date = pilot_day
    f = C.RAW / pid / date / "day.json"
    form = json.loads(f.read_text(encoding="utf-8"))
    form["films"][0]["end"] = ""
    f.write_text(json.dumps(form), encoding="utf-8")
    assert P.run(pid, date) == 1
    status = json.loads((C.INTERIM / pid / date / "status.json").read_text(encoding="utf-8"))
    assert status["state"] == "failed" and "Film 1" in status["error"]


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
