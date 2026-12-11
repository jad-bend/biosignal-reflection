"""Emotion labels taken while watching, from CSV or JSON files, as [{"t": unix seconds, "valence", "arousal", ...}].

One row per label. The time column is the first of TIME_COLS present; its values may be
- unix seconds or milliseconds;
- a date and time ("2026-12-10 14:32:05", ISO; local time unless it carries a zone);
- a clock time on the study day ("14:32" or "14:32:05", local);
- seconds since the film started, with a `film` column saying which film (1 or 2).
Valence and arousal are read from the columns named below (any case); other numeric columns are kept as extras.
"""

from __future__ import annotations

import csv
import io
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

TIME_COLS = ["t", "t_unix", "unix", "timestamp", "time", "datetime", "date_time", "clock", "created_at", "t_film", "film_s", "elapsed_s"]
NAMES = {"valence": ["valence", "val", "v", "pleasure"], "arousal": ["arousal", "aro", "a"]}


def _rows(path: Path) -> list[dict]:
    text = path.read_text(encoding="utf-8-sig")
    if path.suffix.lower() == ".json":
        data = json.loads(text)
        if isinstance(data, dict):
            data = data.get("labels") or data.get("rows") or next((v for v in data.values() if isinstance(v, list)), [])
        return [{str(k).strip().lower(): v for k, v in r.items()} for r in data if isinstance(r, dict)]
    try:
        dialect = csv.Sniffer().sniff(text[:4096], delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    return [{(k or "").strip().lower(): (v or "").strip() for k, v in r.items()} for r in csv.DictReader(io.StringIO(text), dialect=dialect)]


def _num(v) -> float | None:
    try:
        x = float(v)
        return x if x == x else None
    except (TypeError, ValueError):
        return None


def _time(v, date: str, tz: timezone, film_starts: list[float], film: float | None, col: str) -> float | None:
    x = _num(v)
    if x is not None:
        if x > 1e11:
            return x / 1000
        if x > 1e9:
            return x
        if film is not None and 1 <= film <= len(film_starts):  # seconds into film 1 or 2
            return film_starts[int(film) - 1] + x
        return None
    s = str(v).strip()
    if re.fullmatch(r"\d{1,2}:\d\d(:\d\d(\.\d+)?)?", s):
        if col in ("t_film", "film_s", "elapsed_s") and film is not None and 1 <= film <= len(film_starts):
            parts = [float(p) for p in s.split(":")]
            sec = parts[0] * 60 + parts[1] if len(parts) == 2 else parts[0] * 3600 + parts[1] * 60 + parts[2]
            return film_starts[int(film) - 1] + sec
        parts = s.split(":")
        h, m = int(parts[0]), int(parts[1])
        sec = float(parts[2]) if len(parts) > 2 else 0.0
        y, mo, d = (int(p) for p in date.split("-"))
        return datetime(y, mo, d, h, m, tzinfo=tz).timestamp() + sec
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return (dt if dt.tzinfo else dt.replace(tzinfo=tz)).timestamp()


def read(files: list[Path], date: str, tz_offset_min: int, film_starts: list[float]) -> tuple[list[dict], list[str]]:
    """(labels sorted by time, problems worth telling the researcher)"""
    tz = timezone(timedelta(minutes=tz_offset_min))
    out, problems = [], []
    for f in files:
        try:
            rows = _rows(f)
        except (ValueError, UnicodeDecodeError) as e:
            problems.append(f"{f.name}: not readable as CSV or JSON ({e})")
            continue
        if not rows:
            problems.append(f"{f.name}: no rows")
            continue
        cols = list(rows[0])
        tcol = next((c for c in TIME_COLS if c in cols), None)
        if not tcol:
            problems.append(f"{f.name}: no time column (expected one of {', '.join(TIME_COLS)}; found {', '.join(cols)})")
            continue
        named = {k: next((c for c in alias if c in cols), None) for k, alias in NAMES.items()}
        used = {tcol, "film", *[c for c in named.values() if c]}
        skipped = 0
        for r in rows:
            t = _time(r.get(tcol), date, tz, film_starts, _num(r.get("film")), tcol)
            if t is None:
                skipped += 1
                continue
            lab = {"t": round(t, 3)}
            for k, c in named.items():
                if c and _num(r.get(c)) is not None:
                    lab[k] = _num(r[c])
            extra = {c: _num(r[c]) for c in cols if c not in used and _num(r.get(c)) is not None}
            if extra:
                lab["extra"] = extra
            if len(lab) > 1:
                out.append(lab)
            else:
                skipped += 1
        if skipped:
            problems.append(f"{f.name}: {skipped} of {len(rows)} rows skipped (time or values not readable)")
        if not any(named.values()):
            problems.append(f"{f.name}: no valence or arousal column; kept other numeric columns as extras")
    return sorted(out, key=lambda x: x["t"]), problems


def to_five(x: float, lo: float, hi: float) -> float:
    """A rating on the researcher's scale [lo, hi] mapped onto the app's 1-5."""
    if hi <= lo:
        return x
    return round(1 + 4 * (min(max(x, lo), hi) - lo) / (hi - lo), 2)
