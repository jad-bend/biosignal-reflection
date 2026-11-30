"""Step 4: Physiol_Rec/<pid>/[start]_[end].csv (1 Hz) -> interim/physio/<pid>.parquet.

Columns: heart_rate (bpm), motion (RMS acceleration incl. gravity, m/s^2), GSR (uS), battery_info (%),
time ('yyyy/mm/dd H:MM:SS'; at midnight the release writes only 'yyyy/mm/dd').
Raw values are kept; hr_valid / gsr_valid flag the device floors (README: 40 bpm, minimal GSR).
"""

from __future__ import annotations

import re
from pathlib import Path

import pandas as pd

from . import config as C

ONE_HZ = re.compile(r"^\d{14}_\d{14}\.csv$")


def parse_time(s: pd.Series) -> pd.Series:
    s = s.astype(str).str.strip()
    s = s.where(s.str.contains(" "), s + " 0:00:00")  # date-only cells are midnight
    return pd.to_datetime(s, format="%Y/%m/%d %H:%M:%S")


def one_hz_files(pid_dir: Path) -> list[Path]:
    return sorted(p for p in pid_dir.iterdir() if ONE_HZ.match(p.name))


def load_participant(pid_dir: Path) -> pd.DataFrame:
    parts = []
    for f in one_hz_files(pid_dir):
        try:
            d = pd.read_csv(f, encoding="utf-8")
        except UnicodeDecodeError:
            d = pd.read_csv(f, encoding="gb18030")
        d["source_file"] = f.name
        parts.append(d)
    if not parts:
        return pd.DataFrame()
    df = pd.concat(parts, ignore_index=True)
    df = df.rename(columns={"heart_rate": "hr", "GSR": "gsr", "battery_info": "battery"})
    df["time"] = parse_time(df["time"])
    df = df.sort_values("time", kind="stable")
    n0 = len(df)
    df = df.drop_duplicates(subset="time", keep="first").reset_index(drop=True)
    df.attrs["duplicates_dropped"] = n0 - len(df)
    df["hr_valid"] = df.hr > C.HR_FLOOR
    df["gsr_valid"] = (df.gsr - C.GSR_FLOOR).abs() > C.GSR_FLOOR_TOL
    df["motion_dyn"] = (df.motion - C.GRAVITY).abs()
    df["participant_id"] = pid_dir.name
    df["date"] = df.time.dt.date.astype(str)
    return df


def run(pids: list[str] | None = None) -> pd.DataFrame:
    """Writes one parquet per participant; returns a per-participant summary."""
    out = C.INTERIM / "physio"
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    for pid_dir in sorted(p for p in C.PHYSIO_DIR.iterdir() if p.is_dir()):
        if pids and pid_dir.name not in pids:
            continue
        df = load_participant(pid_dir)
        if df.empty:
            rows.append({"participant_id": pid_dir.name, "files": 0, "hours": 0.0})
            continue
        df.to_parquet(out / f"{pid_dir.name}.parquet", index=False)
        rows.append({
            "participant_id": pid_dir.name,
            "files": df.source_file.nunique(),
            "rows": len(df),
            "hours": len(df) / 3600,
            "duplicates_dropped": df.attrs.get("duplicates_dropped", 0),
            "hr_valid_share": float(df.hr_valid.mean()),
            "gsr_valid_share": float(df.gsr_valid.mean()),
            "first": df.time.min(),
            "last": df.time.max(),
            "days": df.date.nunique(),
        })
    summary = pd.DataFrame(rows)
    summary.to_csv(C.INTERIM / "physio_summary.csv", index=False)
    return summary
