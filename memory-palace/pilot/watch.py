"""Read a participant's watch export (docs/WATCH_FORMAT.md) into per-second series.

One CSV per sensor (optionally .gz, optionally split into several files sharing the prefix, e.g. one per
hour as the study watch app writes them), first column `t` in unix milliseconds:
    hr*.csv         t,bpm[,status]          heart rate; bpm <= 25 or >= 230, or status < 0 (no skin contact), dropped
    accel*.csv      t,x,y,z                 m/s², any rate
    offbody*.csv    t,on_wrist              1 worn, 0 not worn; seconds not worn are blanked everywhere
                                            (Biosignal Live calls it wrist.csv; its files also have a t_watch column, ignored)
    eda*.csv        t,us[,status]           skin conductance, microsiemens (not on the Galaxy Watch6)
    skin_temp*.csv  t,celsius               (needs Samsung's Health Sensor SDK on the Galaxy Watch6)
    ppg*.csv, steps*.csv                    kept for later analysis; not used here
"""

from __future__ import annotations

import gzip
import io
import warnings
from pathlib import Path

import numpy as np

SENSORS = {"hr": "hr", "eda": "eda", "skin_temp": "skin_temp", "accel": "accel", "offbody": "offbody"}


def _table(files: list[Path]) -> dict[str, np.ndarray]:
    """Column name -> float values, over all the files (two days at 25 rows/s is millions of rows, so numpy, not dicts).
    Empty fields become NaN; a broken last line (the watch stopped mid-write) is skipped."""
    parts: list[dict[str, np.ndarray]] = []
    for f in files:
        raw = gzip.open(f, "rt", encoding="utf-8") if f.suffix == ".gz" else open(f, encoding="utf-8")
        with raw as fh:
            header = fh.readline().strip().split(",")
            body = fh.read()
        if not body.strip():
            continue
        try:
            x = np.loadtxt(io.StringIO(body), delimiter=",", ndmin=2)
        except ValueError:
            with warnings.catch_warnings():  # the skipped broken line is expected
                warnings.simplefilter("ignore")
                x = np.genfromtxt(io.StringIO(body), delimiter=",", invalid_raise=False, ndmin=2)
        if x.size and x.shape[1] == len(header):
            parts.append({name: x[:, i] for i, name in enumerate(header)})
    if not parts:
        return {}
    names = [n for n in parts[0] if all(n in p for p in parts)]
    return {n: np.concatenate([p[n] for p in parts]) for n in names}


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

    c = _table(_files(d, "hr"))
    if "t" in c and "bpm" in c:
        t, bpm = c["t"], c["bpm"]
        ok = np.isfinite(bpm) & (bpm > 25) & (bpm < 230)
        if "status" in c:
            ok &= ~(c["status"] < 0)
        out["hr"] = _per_second(t[ok], bpm[ok], "median")
    c = _table(_files(d, "eda"))
    if "t" in c and "us" in c:
        ok = np.isfinite(c["us"]) & (c["us"] >= 0)
        if "status" in c:
            ok &= ~(c["status"] < 0)
        out["eda"] = _per_second(c["t"][ok], c["us"][ok], "mean")
    c = _table(_files(d, "skin_temp"))
    if "t" in c and "celsius" in c:
        ok = np.isfinite(c["celsius"]) & (c["celsius"] > 15) & (c["celsius"] < 45)
        out["skin_temp"] = _per_second(c["t"][ok], c["celsius"][ok], "mean")
    c = _table(_files(d, "accel"))
    if all(k in c for k in "txyz"):
        mag = np.sqrt(c["x"] ** 2 + c["y"] ** 2 + c["z"] ** 2)
        ok = np.isfinite(mag)
        out["motion"] = _per_second(c["t"][ok], mag[ok], "sd")  # spread of acceleration within each second
    c = _table(_files(d, "offbody") + _files(d, "wrist"))
    if "t" in c and "on_wrist" in c:
        out["on_wrist"] = _per_second(c["t"], c["on_wrist"], "last")
    if "on_wrist" in out:
        out = _blank_off_wrist(out)
    return out


def load_many(dirs: list[Path]) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """load() over several folders (e.g. one Biosignal Live recording per film), merged in time order."""
    parts = [load(d) for d in dirs]
    out = {}
    for k in {k for p in parts for k in p}:
        t = np.concatenate([p[k][0] for p in parts if k in p])
        v = np.concatenate([p[k][1] for p in parts if k in p])
        order = np.argsort(t, kind="stable")
        t, v = t[order], v[order]
        keep = np.r_[True, np.diff(t) > 0]  # one value per second where recordings overlap
        out[k] = (t[keep], v[keep])
    return out


def _blank_off_wrist(out: dict) -> dict:
    """Carry the last on/off state forward and drop every reading taken while the watch was off the wrist."""
    ts, state = out.pop("on_wrist")
    for k, (t, v) in list(out.items()):
        i = np.searchsorted(ts, t, side="right") - 1
        worn = np.where(i >= 0, state[np.clip(i, 0, None)], 1) >= 0.5
        out[k] = (t[worn], v[worn])
    return out


def on_day(series: tuple[np.ndarray, np.ndarray], day_start: int, n: int = 86400) -> np.ndarray:
    """An n-long array of seconds from day_start, a day by default (NaN where there is no reading)."""
    t, v = series
    x = np.full(n, np.nan)
    i = t - day_start
    ok = (i >= 0) & (i < n)
    x[i[ok]] = v[ok]
    return x
