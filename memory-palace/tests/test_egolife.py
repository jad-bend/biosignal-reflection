"""EgoLife conversion units (no EgoLife data needed)."""

from __future__ import annotations

import numpy as np
import pytest

from egolife import config as C
from egolife import parse, signals
from egolife.export import day_date, day_start_unix
from egolife.video import clip_start

CAPTION = """1
00:09:43,500 --> 00:09:44,800
我拿着手机

2
00:09:45,000 --> 00:09:47,366
我面向餐桌拿着手机
"""

TRANSCRIPT = """1
00:09:47,100 --> 00:09:50,766
Jake: 好然后一个秒表
Jake: Okay, then we need a stopwatch.

2
00:09:54,700 --> 00:09:55,700
Shure:  时间戳呗
Shure: Mark a timestamp, right?
"""


@pytest.fixture()
def raw(tmp_path, monkeypatch):
    for kind, text in (("DenseCaption", CAPTION), ("Transcript", TRANSCRIPT)):
        d = tmp_path / "EgoLifeCap" / kind / "A1_JAKE" / "DAY1"
        d.mkdir(parents=True)
        (d / "A1_JAKE_DAY1_11000000.srt").write_text(text, encoding="utf-8")
    monkeypatch.setattr(C, "EGOLIFE", tmp_path)
    return tmp_path


def test_clip_start_is_seconds_after_midnight():
    assert clip_start("DAY1_A1_JAKE_11094208.mp4") == pytest.approx(11 * 3600 + 9 * 60 + 42.08)


def test_srt_times_are_relative_to_the_file_hour(raw):
    cap = parse.captions("A1_JAKE", "DAY1")
    assert cap[0] == {"t0": 11 * 3600 + 9 * 60 + 43.5, "t1": 11 * 3600 + 9 * 60 + 44.8, "text": "我拿着手机"}
    tr = parse.transcript("A1_JAKE", "DAY1")
    assert [(t["speaker"], t["en"]) for t in tr] == [("Jake", "Okay, then we need a stopwatch."), ("Shure", "Mark a timestamp, right?")]
    assert tr[0]["zh"] == "好然后一个秒表"
    assert parse.hhmmss(tr[0]["t0"]) == "11:09:47" and parse.parse_hhmmss("11:09:47") == 40187


def test_smoothing_never_crosses_gaps():
    x = np.array([1.0, 1.0, np.nan, 5.0, 5.0])
    s = signals._smooth(x, 3)
    assert np.isnan(s[2]) and s[0] == 1.0 and s[4] == 5.0


def test_bins_need_a_third_of_the_bin():
    x = np.full(signals.DAY, np.nan)
    x[0:30] = 60.0  # a full first bin
    x[30:35] = 90.0  # 5 s of the second: too little
    out = signals.bins(x, 1000, 1)
    assert out == [[1000 + 15, 60.0]]


def test_nominal_dates_start_on_a_monday_at_utc8():
    assert day_date("DAY1") == C.NOMINAL_DAY1 and day_date("DAY3") == "2025-03-05"
    assert day_start_unix("2025-03-03") == 1740931200  # 2025-03-03 00:00 at UTC+8
