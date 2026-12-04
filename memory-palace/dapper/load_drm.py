"""Step 3: DRM.xlsx -> interim/drm.parquet (one row per recalled event).

The 'start | end time' cell holds both times as 'HH:MM|HH:MM' (hours may be one digit, and
'24:00' occurs). Times are attached to night_date = the submission date (all submissions in the
release are 23:00-23:59; a submission before 06:00 would belong to the previous night).
"""

from __future__ import annotations

import datetime as dt

import pandas as pd

from . import config as C
from .common import add_affect, batch_of, strip_strings


def hhmm_to_minutes(s: str) -> int:
    """'9:05' -> 545, '24:00' -> 1440."""
    h, m = str(s).strip().split(":")
    h, m = int(h), int(m)
    if not (0 <= h <= 24 and 0 <= m < 60) or (h == 24 and m):
        raise ValueError(f"bad time {s!r}")
    return h * 60 + m


def parse_span(cell: str) -> tuple[int, int]:
    a, b = str(cell).split("|")
    return hhmm_to_minutes(a), hhmm_to_minutes(b)


def night_date(submitted: pd.Timestamp) -> dt.date:
    d = submitted.date()
    return d - dt.timedelta(days=1) if submitted.hour < C.EARLY_MORNING_HOUR else d


def event_times(night: dt.date, start_min: int, end_min: int) -> tuple[pd.Timestamp, pd.Timestamp, bool]:
    """(start_dt, end_dt, crossed_midnight). end < start means the event ran past midnight."""
    base = pd.Timestamp(night)
    start = base + pd.Timedelta(minutes=start_min)
    crossed = end_min < start_min
    end = base + pd.Timedelta(minutes=end_min + (1440 if crossed else 0))
    return start, end, crossed


def load(path=C.DRM_XLSX) -> pd.DataFrame:
    raw = strip_strings(pd.read_excel(path))
    df = pd.DataFrame({
        "event_id": raw["Event ID"].astype(str),
        "participant_id": raw["Participant ID"].astype(int).astype(str),
        "submission_time": pd.to_datetime(raw["Submission time"], format="%Y/%m/%d %H:%M:%S"),
        "complete_ms": raw["Time to complete (milliseconds)"],
        "span_raw": raw["start | end time"].astype(str),
    })
    affect = add_affect(raw[[c for c in raw.columns if c.startswith("PANAS_")] + ["Valence", "Arousal"]].copy())
    df = pd.concat([df, affect], axis=1)
    df = df.dropna(subset=["valence"]).reset_index(drop=True)  # README: missing records are NaN rows

    spans = df.span_raw.map(parse_span)
    df["start_hhmm"] = df.span_raw.str.split("|").str[0].str.strip()
    df["end_hhmm"] = df.span_raw.str.split("|").str[1].str.strip()
    df["night_date"] = df.submission_time.map(night_date)
    times = [event_times(n, s, e) for n, (s, e) in zip(df.night_date, spans)]
    df["start_dt"] = [t[0] for t in times]
    df["end_dt"] = [t[1] for t in times]
    df["crossed_midnight"] = [t[2] for t in times]
    df["early_morning"] = df.start_dt.dt.hour < C.EARLY_MORNING_HOUR
    df["zero_length"] = df.start_dt == df.end_dt
    df["duration_min"] = (df.end_dt - df.start_dt).dt.total_seconds() / 60
    df["night_date"] = df.night_date.astype(str)
    df["batch"] = df.participant_id.map(batch_of)
    df["event_n"] = df.event_id.str.split("-").str[-1].astype(int)
    df["drm_record_id"] = df.participant_id + "_" + df.night_date
    n = df.groupby("drm_record_id").event_id.transform("size")
    lo, hi = C.DRM_EVENTS_EXPECTED
    df["record_size_ok"] = n.between(lo, hi)
    return df.sort_values(["participant_id", "start_dt", "event_n"]).reset_index(drop=True)


def run() -> pd.DataFrame:
    df = load()
    C.INTERIM.mkdir(parents=True, exist_ok=True)
    df.to_parquet(C.INTERIM / "drm.parquet", index=False)
    return df
