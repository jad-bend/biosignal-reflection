"""Field-study processing units (no devices, models or recordings needed)."""

from __future__ import annotations

import gzip

import numpy as np
import pytest

from study import caption, segment
from study import config as C
from study import watch as W
from study.export import day_start_unix, local_date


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


def test_on_day_places_seconds_after_local_midnight():
    base = day_start_unix("2026-12-08", -300)
    x = W.on_day((np.array([base + 5, base + 86400 + 1]), np.array([1.0, 2.0])), base)
    assert x[5] == 1.0 and np.isnan(x[0]) and np.isfinite(x).sum() == 1


def test_local_dates_and_day_starts():
    assert day_start_unix("2026-12-08", -300) == 1796706000  # 2026-12-08 00:00 at UTC-5
    assert local_date(1796706000, -300) == "2026-12-08" and local_date(1796706000 - 1, -300) == "2026-12-07"


def test_caption_times_are_window_middles():
    assert caption.times(62.19) == [15.0, 45.0]  # the last 2 s do not get their own frame
    assert caption.times(75) == [15.0, 45.0, 74.0]
    assert caption.times(5) == [4.0]


def test_segment_clock_reads_and_writes_local_times():
    meta = {"start_unix": day_start_unix("2026-12-08", -300) + 9 * 3600 + 30, "duration_s": 600}
    fmt, parse = segment.clock(meta, -300)
    assert fmt(0) == "09:00:30" and fmt(90) == "09:02:00"
    assert parse("09:02:00") == 90 and parse("nonsense") is None


def ep(a, b, title="x", people=()):
    return {"start_s": a, "end_s": b, "title": title, "summary": "", "place": "", "people": list(people), "category": "work"}


def test_tidy_covers_the_recording_and_merges_short_episodes():
    eps = segment.tidy([ep(20, 900, "A"), ep(950, 1100, "short", ["a friend"]), ep(1100, 2000, "B")], 2100)
    assert [(e["title"], e["start_s"], e["end_s"]) for e in eps] == [("A", 0.0, 1100), ("B", 1100, 2100)]
    assert eps[0]["people"] == ["a friend"]  # the merged episode keeps who was there
    assert segment.tidy([ep(0, 100)], 200)[0]["end_s"] == 200  # a lone episode stretches to the end
    assert C.MIN_EPISODE_S == 420


def test_blocks_group_by_type_and_place_and_one_odd_block_is_smoothed():
    lab = lambda b, t, p: {"block": b, "type": t, "place": p, "activity": ""}  # noqa: E731
    labels = [lab(0, "meal", "Kitchen"), lab(1, "meal", "the kitchen"), lab(2, "home", "kitchen"), lab(3, "meal", "kitchen"),
              lab(4, "errand", "Supermarket"), lab(6, "errand", "supermarket")]  # block 5 unlabelled: takes block 4's
    assert segment.group(labels, 7) == [(0, 4), (4, 7)]


class _FakeMic:
    """Stands in for projectaria-tools' provider: 2-channel int32 audio far below full scale, with offsets per mic."""

    def __init__(self, records):
        self.records = records

    def get_audio_configuration(self, sid):
        return type("Cfg", (), {"sample_rate": 1000, "num_channels": 2})()

    def get_num_data(self, sid):
        return len(self.records)

    def get_audio_data_by_index(self, sid, i):
        t, data = self.records[i]
        return type("A", (), {"data": data})(), type("R", (), {"capture_timestamps_ns": [t]})()


def test_aria_audio_loses_mic_offsets_and_is_brought_to_a_usable_level():
    from study import aria

    rng = np.random.default_rng(0)
    records = []
    for k in range(40):  # 40 records of 0.1 s at 1 kHz: a tone at about -60 dBFS plus offsets of 400k and -2M
        tone = (2_000_000 * np.sin(np.arange(100) / 3 + k)).astype(np.int64)
        both = np.stack([tone + 400_000, tone - 2_000_000 + rng.integers(-50, 50, 100)], 1).reshape(-1)
        records.append((k * 100_000_000, both.astype(np.int32).tolist()))
    out, rate, gain_db = aria._audio(_FakeMic(records), {"mic": 1}, 0, 4_000_000_000)
    assert rate == 1000 and len(out) == 4000
    assert abs(float(out.mean())) < 0.03  # offsets gone (left in, the mean would be about -0.12)
    assert 0.25 < float(np.abs(out).max()) <= 0.99 and gain_db > 40  # was about -60 dBFS, now near -10


def test_aria_companion_json_gives_the_start_and_orders_recordings(tmp_path, monkeypatch):
    from study import aria

    monkeypatch.setattr(C, "RAW", tmp_path)
    d = tmp_path / "P01" / "aria"
    d.mkdir(parents=True)
    for name, start in (("b.vrs", 200), ("a.vrs", 300), ("c.vrs", 100)):
        (d / name).write_bytes(b"x")
        (d / f"{name}.json").write_text(f'{{"start_time": {start}, "recording_profile": "profile29"}}', encoding="utf-8")
    assert aria.companion(d / "a.vrs")["recording_profile"] == "profile29"
    assert [f.name for f in aria.recordings("P01")] == ["c.vrs", "b.vrs", "a.vrs"]
    (d / "c.vrs.json").write_text("not json", encoding="utf-8")
    assert aria.companion(d / "c.vrs") == {}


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
