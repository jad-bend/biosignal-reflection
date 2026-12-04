"""DAPPER pipeline unit tests (no participant data needed)."""

from __future__ import annotations

import datetime as dt

import numpy as np
import pandas as pd
import pytest

from dapper import config as C
from dapper import describe, labels
from dapper.load_drm import event_times, hhmm_to_minutes, night_date, parse_span
from dapper.load_esm import parse_people
from dapper.load_physio import parse_time
from dapper.match import flags, is_match, overlap_seconds
from dapper.windows import scr_count

T = pd.Timestamp


# --- time parsing ---------------------------------------------------------------------------
def test_hhmm_variants():
    assert hhmm_to_minutes("9:05") == 545
    assert hhmm_to_minutes(" 18:35") == 1115
    assert hhmm_to_minutes("24:00") == 1440
    with pytest.raises(ValueError):
        hhmm_to_minutes("24:30")
    assert parse_span(" 18:35|19:00 ") == (1115, 1140)


def test_physio_time_formats():
    s = parse_time(pd.Series(["2019/11/24 9:24:57", "2019/11/25", "2019/11/25 23:59:59"]))
    assert list(s) == [T("2019-11-24 09:24:57"), T("2019-11-25 00:00:00"), T("2019-11-25 23:59:59")]


def test_night_date_and_midnight_crossing():
    assert night_date(T("2019-11-25 23:02:16")) == dt.date(2019, 11, 25)
    assert night_date(T("2019-11-26 00:30:00")) == dt.date(2019, 11, 25)  # late submission -> previous night
    s, e, crossed = event_times(dt.date(2019, 11, 25), 23 * 60, 30)  # 23:00 | 00:30
    assert crossed and s == T("2019-11-25 23:00") and e == T("2019-11-26 00:30")
    s, e, crossed = event_times(dt.date(2019, 11, 25), 1380, 1440)  # 23:00 | 24:00
    assert not crossed and e == T("2019-11-26 00:00")


# --- code mapping ---------------------------------------------------------------------------
def test_code_maps_match_matlab_order():
    assert [labels.PLACE[i] for i in (1, 3, 7, 11)] == ["classroom", "student dormitory", "department building", "other off-campus"]
    assert list(labels.PEOPLE.values()) == ["self", "teacher", "classmate", "family member", "unknown stranger"]
    assert labels.ACTIVITY[4] == "non-academic personal"
    assert labels.PANAS_ITEMS[2] == "alert" and labels.PANAS_ITEMS[8] == "afraid"
    assert set(labels.PA_ITEMS) | set(labels.NA_ITEMS) == set(labels.PANAS_ITEMS)


def test_people_parsing():
    assert parse_people(" 1|3 ") == ["self", "classmate"]
    assert parse_people("1") == ["self"]
    assert parse_people("nan") == []
    with pytest.raises(ValueError):
        parse_people("1|9")


def test_palace_category():
    assert labels.palace_category("library", "major-related academic") == "work"
    assert labels.palace_category("canteen", "non-academic personal") == "meal"
    assert labels.palace_category("student dormitory", "non-academic personal") == "home"
    assert labels.palace_category(None, None) == "uncategorized"


# --- overlap logic --------------------------------------------------------------------------
def test_overlap_rules():
    ws, we = T("2019-11-25 09:10"), T("2019-11-25 09:40")
    assert is_match(ws, we, T("2019-11-25 09:30"), T("2019-11-25 10:00"))
    assert overlap_seconds(ws, we, T("2019-11-25 09:30"), T("2019-11-25 10:00")) == 600
    assert not is_match(ws, we, T("2019-11-25 09:40"), T("2019-11-25 10:00"))  # touching ends: no overlap
    assert not is_match(ws, we, T("2019-11-25 08:00"), T("2019-11-25 09:10"))
    assert is_match(ws, we, T("2019-11-25 09:20"), T("2019-11-25 09:20"))  # zero-length inside window
    assert not is_match(ws, we, T("2019-11-25 10:00"), T("2019-11-25 10:00"))


def test_recall_flags():
    f = flags({"na": 1.0, "valence": 0.0, "arousal": 0.0})
    assert f["amplified_negative"] and not f["softened"]
    f = flags({"na": 0.0, "valence": -1.0, "arousal": 2.0})
    assert f["amplified_negative"] and f["amplified_arousal"]
    f = flags({"na": -1.2, "valence": 1.0, "arousal": -1.0})
    assert f["softened"] and f["dampened_arousal"] and not f["amplified_negative"]
    assert C.AMPLIFY_NA == 1.0 and C.AMPLIFY_VALENCE == -1.0 and C.AMPLIFY_AROUSAL == 1.0


# --- physiology features --------------------------------------------------------------------
def test_scr_count():
    flat = np.full(60, 1.0)
    assert scr_count(flat) == 0
    x = np.array([1.0, 1.02, 1.05, 1.09, 1.08, 1.07, 1.07, 1.07, 1.07, 1.07, 1.07, 1.10, 1.20, 1.15])
    assert scr_count(x) == 2  # 1.00->1.09 (0.09) and 1.07->1.20 (0.13)
    assert scr_count(np.array([1.0, 1.02, 1.04, 1.03])) == 0  # rise 0.04 < 0.05
    assert scr_count(np.array([1.0, np.nan, 1.2])) == 0  # invalid samples break a run


# --- synthetic descriptions -----------------------------------------------------------------
def test_descriptions_are_neutral():
    d = describe.describe(T("2019-11-25 14:10"), T("2019-11-25 15:30"), "library", ["self", "classmate"], "major-related academic")
    assert d == "Afternoon coursework in the library with classmates."
    assert describe.describe(T("2019-11-25 20:00"), T("2019-11-25 20:30"), "student dormitory", ["self"], "non-academic personal") \
        == "Evening personal time in the dorm alone."
    u = describe.describe(T("2019-11-25 08:00"), T("2019-11-25 09:00"), None, None, None)
    assert "recalled" in u and "60-minute" in u
    words = {"happy", "sad", "stress", "anxious", "upset", "calm", "excited", "angry", "nervous", "bored"}
    assert not words & set(d.lower().replace(".", "").split())
