"""Biosignal recordings from live devices: one CSV per local day.

    data/recordings/<source>/<YYYY-MM-DD>.csv      t_unix,signal,value

`source` is the device, e.g. "ring" (the SY15-B). A recording day is served to the UI in the same day format as a dataset day
(see docs/DATA_FORMAT.md), just without episodes.
"""

from __future__ import annotations

import csv
import time
from collections import deque
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, TextIO

SIGNAL_META: dict[str, dict[str, str]] = {
    "hr": {"label": "Heart rate", "unit": "bpm", "source": "PPG"},
    "hrv": {"label": "HRV", "unit": "ms", "source": "PPG"},
    "spo2": {"label": "SpO₂", "unit": "%", "source": "PPG"},
    "temp": {"label": "Skin temperature", "unit": "°C", "source": "thermistor"},
    "stress": {"label": "Stress (ring)", "unit": "", "source": "PPG"},
}


def local_day(t: float) -> date:
    return datetime.fromtimestamp(t).date()


def local_midnight(d: date) -> int:
    return int(datetime(d.year, d.month, d.day).timestamp())


def tz_offset_min(d: date) -> int:
    off = datetime(d.year, d.month, d.day, 12).astimezone().utcoffset() or timedelta(0)
    return int(off.total_seconds() // 60)


class Recorder:
    """Appends samples to today's CSV and keeps a short in-memory tail for new browser tabs."""

    def __init__(self, root: Path, tail_s: float = 3 * 3600) -> None:
        self.root = root
        self.tail_s = tail_s
        self.tail: deque[tuple[float, str, float]] = deque()
        self._fh: TextIO | None = None
        self._w: Any = None
        self._day: date | None = None

    def _writer(self, t: float) -> Any:
        d = local_day(t)
        if d != self._day:
            self.close()
            self.root.mkdir(parents=True, exist_ok=True)
            path = self.root / f"{d.isoformat()}.csv"
            new = not path.exists()
            self._fh = path.open("a", newline="", encoding="utf-8")
            self._w = csv.writer(self._fh)
            if new:
                self._w.writerow(["t_unix", "signal", "value"])
            self._day = d
        return self._w

    def add(self, t: float, signal: str, value: float) -> None:
        self._writer(t).writerow([f"{t:.3f}", signal, f"{value:g}"])
        assert self._fh is not None
        self._fh.flush()
        self.tail.append((t, signal, value))
        cutoff = time.time() - self.tail_s
        while self.tail and self.tail[0][0] < cutoff:
            self.tail.popleft()

    def close(self) -> None:
        if self._fh:
            self._fh.close()
        self._fh = self._w = self._day = None


def recording_days(root: Path) -> list[str]:
    return sorted(p.stem for p in root.glob("????-??-??.csv"))


def load_recording_day(root: Path, day: str) -> dict[str, Any]:
    d = date.fromisoformat(day)
    signals: dict[str, dict[str, Any]] = {}
    path = root / f"{day}.csv"
    if path.exists():
        with path.open(encoding="utf-8") as fh:
            for row in csv.DictReader(fh):
                try:
                    t, v = float(row["t_unix"]), float(row["value"])
                except (KeyError, ValueError):
                    continue
                sig = row.get("signal") or "hr"
                if sig not in signals:
                    signals[sig] = {**SIGNAL_META.get(sig, {"label": sig, "unit": "", "source": ""}), "samples": []}
                signals[sig]["samples"].append([round(t, 3), v])
    for s in signals.values():
        s["samples"].sort(key=lambda p: p[0])
    return {
        "date": day,
        "label": "Live recording",
        "tz_offset_min": tz_offset_min(d),
        "day_start": local_midnight(d),
        "episodes": [],
        "signals": signals,
        "annotations": [],
    }
