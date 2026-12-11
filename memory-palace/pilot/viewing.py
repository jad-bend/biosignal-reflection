"""One film viewing, as exported after a session (a .zip or its folder):

    README.txt                       what was watched, when, by whom
    watcher_log.json                 the watcher page: film, settings (label scale), clock [wall_ms, film_s, playing],
                                     events (play / pause / seek / stop), labels (asked every few minutes), marks
                                     (the participant's own "this moment" ratings), syncs
    film_clock.jsonl                 the Film Clock browser extension: where the film was, every second, and the
                                     page it played on (title, host)
    aligned/heart_rate.csv           heart rate with film_s;  aligned/self_report.csv  every rating with wall_ms and scale;
    aligned/film_events.csv          the watcher's events with local times
    biosignal-live/<session>/        Biosignal Live's recording: hr.csv, accel.csv, wrist.csv, ppg.csv, events.csv
                                     (incl. sync_flash: the window flashed white, to find in the screen recording), ...

All times are unix ms on the computer that ran the session (the same clock for all of them).

    python -m pilot.viewing <viewing.zip or folder>      a summary as JSON (the researcher page shows it)
"""

from __future__ import annotations

import csv
import json
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path


def extract(zip_path: Path, dest: Path) -> Path:
    """Unpack a viewing .zip (skipping macOS metadata and anything that would land outside dest). Returns the folder
    holding watcher_log.json."""
    dest.mkdir(parents=True, exist_ok=True)
    root = dest.resolve()
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            name = info.filename
            if info.is_dir() or name.startswith("__MACOSX/") or Path(name).name.startswith("._"):
                continue
            target = (dest / name).resolve()
            if root not in target.parents:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, open(target, "wb") as out:
                out.write(src.read())
    found = sorted(dest.rglob("watcher_log.json"), key=lambda p: len(p.parts))
    return found[0].parent if found else dest


def _csv(path: Path) -> list[dict]:
    if not path.exists():
        return []
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def _num(v) -> float | None:
    try:
        x = float(v)
        return x if x == x else None
    except (TypeError, ValueError):
        return None


def load(folder: Path) -> dict:
    """Everything the pipeline needs from one viewing folder. Times in unix seconds."""
    log = json.loads((folder / "watcher_log.json").read_text(encoding="utf-8")) if (folder / "watcher_log.json").exists() else {}
    problems: list[str] = []
    if not log:
        problems.append("no watcher_log.json")
    scale = int((log.get("settings") or {}).get("label_scale") or 7)

    # where the film was: the watcher's clock, else the Film Clock extension's
    clock = [(c[0] / 1000, float(c[1]), bool(c[2])) for c in log.get("clock", []) if len(c) >= 3]
    page = {}
    fc = folder / "film_clock.jsonl"
    if fc.exists():
        rows = [json.loads(ln) for ln in fc.read_text(encoding="utf-8").splitlines() if ln.strip()]
        if rows:
            page = {k: rows[-1].get(k) for k in ("title", "host", "source", "duration")}
            if not clock:
                clock = [(r["wall"] / 1000, float(r["t"]), not r.get("paused")) for r in rows if "wall" in r and "t" in r]
    events = [{"t": e["wall_ms"] / 1000, "film_s": e.get("film_s"), "type": e.get("type"), "detail": e.get("detail", "")}
              for e in log.get("events", []) if "wall_ms" in e]
    plays = [e["t"] for e in events if e["type"] == "play"] or [t for t, _, p in clock if p]
    stops = [e["t"] for e in events if e["type"] == "stop"]
    start = min(plays) if plays else (clock[0][0] if clock else None)
    end = max(stops) if stops else (clock[-1][0] if clock else None)

    # ratings: aligned/self_report.csv has them all with the time they were given; else the watcher log
    ratings = []
    for r in _csv(folder / "aligned" / "self_report.csv"):
        t, v, a = _num(r.get("wall_ms")), _num(r.get("valence")), _num(r.get("arousal"))
        if t and v is not None and a is not None:
            ratings.append({"t": t / 1000, "valence": v, "arousal": a, "scale": int(_num(r.get("scale")) or scale),
                            "source": "mark" if r.get("source") == "mark" else "asked"})
    if not ratings:
        for m in log.get("marks", []):
            ratings.append({"t": m["wall_ms"] / 1000, "valence": m["valence"], "arousal": m["arousal"], "scale": scale, "source": "mark"})
        for lab in log.get("labels", []):
            if not lab.get("missed") and lab.get("answered_wall_ms"):
                ratings.append({"t": lab["answered_wall_ms"] / 1000, "valence": lab["valence"], "arousal": lab["arousal"], "scale": scale, "source": "asked"})
    for lab in log.get("labels", []):
        if lab.get("answered_wall_ms") and lab.get("shown_wall_ms") and lab["answered_wall_ms"] < lab["shown_wall_ms"]:
            problems.append("a label was answered before it was shown (watcher_log labels): its time may be wrong")
            break

    # Biosignal Live recordings in the bundle, and their sync flashes
    recordings, flashes = [], []
    for s in sorted({p.parent for p in folder.rglob("session.json")} | {p.parent for p in folder.rglob("hr.csv")}):
        if (s / "hr.csv").exists():
            recordings.append(s)
        for e in _csv(s / "events.csv"):
            if e.get("kind") == "sync_flash" and _num(e.get("t")):
                flashes.append({"t": _num(e["t"]) / 1000, "label": e.get("label", "")})
        for r in _csv(s / "ratings.csv"):  # ratings asked in Biosignal Live itself (1-7)
            t, v, a = _num(r.get("answered")), _num(r.get("valence")), _num(r.get("arousal"))
            if r.get("status") == "answered" and t and v is not None and a is not None:
                ratings.append({"t": t / 1000, "valence": v, "arousal": a, "scale": 7, "source": "app"})
    if not recordings:
        problems.append("no Biosignal Live recording (biosignal-live/<session>/hr.csv)")

    # the computer's time zone, from a row that has both unix and local time
    tz = None
    for r in _csv(folder / "aligned" / "film_events.csv")[:1] or _csv(folder / "aligned" / "heart_rate.csv")[:1]:
        try:
            local = datetime.strptime(r["local_time"][:19], "%Y-%m-%d %H:%M:%S")
            utc = datetime.fromtimestamp(int(float(r["wall_ms"])) // 1000, timezone.utc).replace(tzinfo=None)
            tz = round((local - utc).total_seconds() / 900) * 15
        except (KeyError, ValueError):
            pass

    film = log.get("film") or {}
    title = re.sub(r"\s*\|[^|]*$", "", page.get("title") or "").strip()  # "Film name | site" -> "Film name"
    return {
        "folder": str(folder),
        "viewing_id": log.get("viewing_id"),
        "pid": log.get("pid"),
        "label": film.get("title"),  # what the researcher called the session
        "title": title or film.get("title") or "",
        "file_name": film.get("file_name") or "",
        "host": page.get("host") or "",
        "source_page": page.get("source") or "",
        "duration_s": film.get("duration_s") or page.get("duration"),
        "mode": (log.get("settings") or {}).get("mode"),
        "label_scale": scale,
        "label_every_min": (log.get("settings") or {}).get("label_every_min"),
        "baseline": log.get("baseline"),
        "start": start, "end": end, "tz_offset_min": tz,
        "clock": clock, "events": events, "ratings": sorted(ratings, key=lambda r: r["t"]),
        "recordings": [str(r) for r in recordings], "flashes": flashes, "problems": problems,
    }


def film_position(clock: list[tuple[float, float, bool]], t: float) -> tuple[float | None, bool]:
    """(where the film was at unix time t, whether it was playing), from the last clock row at or before t."""
    if not clock:
        return None, False
    lo, hi = 0, len(clock) - 1
    if t < clock[0][0]:
        return None, False
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if clock[mid][0] <= t:
            lo = mid
        else:
            hi = mid - 1
    w, f, playing = clock[lo]
    return (f + (t - w) if playing else f), playing


def summary(v: dict) -> dict:
    """What the researcher page shows after a viewing is uploaded."""
    played = sum(b[0] - a[0] for a, b in zip(v["clock"], v["clock"][1:]) if a[2])
    hr = 0
    for r in v["recordings"]:
        hr += max(0, sum(1 for _ in open(Path(r) / "hr.csv", encoding="utf-8")) - 1)
    return {k: v[k] for k in ("viewing_id", "pid", "label", "title", "host", "file_name", "duration_s", "label_scale", "start", "end",
                              "tz_offset_min", "problems")} | {
        "played_s": round(played), "pauses": sum(e["type"] == "pause" for e in v["events"]), "seeks": sum(e["type"] == "seek" for e in v["events"]),
        "ratings": len(v["ratings"]), "marks": sum(r["source"] == "mark" for r in v["ratings"]), "hr_rows": hr,
        "recordings": len(v["recordings"]), "flashes": len(v["flashes"]),
    }


def main() -> None:
    src = Path(sys.argv[1])
    try:
        if src.suffix.lower() == ".zip":
            import tempfile
            with tempfile.TemporaryDirectory() as tmp:
                out = summary(load(extract(src, Path(tmp))))
        else:
            out = summary(load(src))
    except (zipfile.BadZipFile, json.JSONDecodeError, OSError) as e:
        out = {"error": f"Not a viewing export: {e}"}
    sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
    sys.exit(0)

