"""Read a participant's watch export (docs/WATCH_FORMAT.md) into per-second series.

One CSV per sensor (optionally .gz, optionally split into several files sharing the prefix), first
column `t` in unix milliseconds:
    hr*.csv         t,bpm[,status]          heart rate; bpm <= 0 or status < 0 are dropped
    eda*.csv        t,us[,status]           skin conductance, microsiemens
    skin_temp*.csv  t,celsius
    accel*.csv      t,x,y,z                 m/s², any rate
    offbody*.csv    t,on_wrist              1 worn, 0 not worn; seconds not worn are blanked everywhere
    ppg*.csv        t,green[,ir,red]        kept for later analysis (heart-rate variability); not used here
"""

from __future__ import annotations

import csv
import gzip
import io
from pathlib import Path

import numpy as np

SENSORS = {"hr": "hr", "eda": "eda", "skin_temp": "skin_temp", "accel": "accel", "offbody": "offbody"}


def _rows(files: list[Path]) -> list[dict]:
    rows: list[dict] = []
    for f in files:
        raw = gzip.open(f, "rt", encoding="utf-8") if f.suffix == ".gz" else open(f, encoding="utf-8")
        with raw as fh:
            rows += list(csv.DictReader(io.StringIO(fh.read())))
    return rows


def _files(d: Path, prefix: str) -> list[Path]:
    if not d.exists():
        return []
    out = [f for f in sorted(d.iterdir()) if f.name.startswith(prefix) and (f.name.endswith(".csv") or f.name.endswith(".csv.gz"))]
    if prefix == "hr":  # hr*.csv must not swallow other sensors starting with "hr"
        out = [f for f in out if f.name[2:3] in ("", ".", "_", "-")]
    return out


def _per_second(t_ms: np.ndarray, v: np.ndarray, how: str) -> tuple[np.ndarray, np.ndarray]:
    if not len(t_ms):
        return np.array([], dtype=np.int64), np.array([])
    sec = (t_ms // 1000).astype(np.int64)
    order = np.argsort(sec, kind="stable")
    sec, v = sec[order], v[order]
    uniq, start = np.unique(sec, return_index=True)
    groups = np.split(v, start[1:])
    if how == "median":
        vals = np.array([np.median(g) for g in groups])
    elif how == "sd":
        vals = np.array([np.std(g) if len(g) >= 3 else np.nan for g in groups])
    elif how == "last":
        vals = np.array([g[-1] for g in groups])
    else:
        vals = np.array([np.mean(g) for g in groups])
    return uniq, vals


def load(d: Path) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """sensor -> (unix seconds, value per second). Sensors with no file are absent."""
    out: dict[str, tuple[np.ndarray, np.ndarray]] = {}

    def col(rows, name):
        return np.array([float(r[name]) if r.get(name) not in (None, "") else np.nan for r in rows])

    rows = _rows(_files(d, "hr"))
    if rows:
        t, bpm = col(rows, "t"), col(rows, "bpm")
        ok = np.isfinite(bpm) & (bpm > 25) & (bpm < 230)
        if "status" in rows[0]:
            ok &= ~(col(rows, "status") < 0)
        out["hr"] = _per_second(t[ok], bpm[ok], "median")
    rows = _rows(_files(d, "eda"))
    if rows:
        t, us = col(rows, "t"), col(rows, "us")
        ok = np.isfinite(us) & (us >= 0)
        if "status" in rows[0]:
            ok &= ~(col(rows, "status") < 0)
        out["eda"] = _per_second(t[ok], us[ok], "mean")
    rows = _rows(_files(d, "skin_temp"))
    if rows:
        t, c = col(rows, "t"), col(rows, "celsius")
        ok = np.isfinite(c) & (c > 15) & (c < 45)
        out["skin_temp"] = _per_second(t[ok], c[ok], "mean")
    rows = _rows(_files(d, "accel"))
    if rows:
        t = col(rows, "t")
        mag = np.sqrt(col(rows, "x") ** 2 + col(rows, "y") ** 2 + col(rows, "z") ** 2)
        ok = np.isfinite(mag)
        out["motion"] = _per_second(t[ok], mag[ok], "sd")  # spread of acceleration within each second
    rows = _rows(_files(d, "offbody"))
    if rows:
        t, w = col(rows, "t"), col(rows, "on_wrist")
        out["on_wrist"] = _per_second(t, w, "last")
    if "on_wrist" in out:
        out = _blank_off_wrist(out)
    return out


def _blank_off_wrist(out: dict) -> dict:
    """Carry the last on/off state forward and drop every reading taken while the watch was off the wrist."""
    ts, state = out.pop("on_wrist")
    for k, (t, v) in list(out.items()):
        i = np.searchsorted(ts, t, side="right") - 1
        worn = np.where(i >= 0, state[np.clip(i, 0, None)], 1) >= 0.5
        out[k] = (t[worn], v[worn])
    return out


def on_day(series: tuple[np.ndarray, np.ndarray], day_start: int) -> np.ndarray:
    """A 86400-long array for one local day (NaN where there is no reading)."""
    t, v = series
    x = np.full(86400, np.nan)
    i = t - day_start
    ok = (i >= 0) & (i < 86400)
    x[i[ok]] = v[ok]
    return x
