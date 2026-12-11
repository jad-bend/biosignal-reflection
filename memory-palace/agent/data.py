"""What the single agent reads: a pilot day (data/datasets/pilot/days/<pid>/<date>.json, written by pilot/process.py),
the participant's profile (profiles/<pid>.json: the baseline survey, and the insights earlier reflections saved)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from pilot import config as C


def day_path(pid: str, date: str) -> Path:
    return C.EXPORT / "days" / pid / f"{date}.json"


def profile_path(pid: str) -> Path:
    return C.EXPORT / "profiles" / f"{pid}.json"


class Day:
    def __init__(self, doc: dict):
        self.doc = doc
        self.tz = int(doc.get("tz_offset_min") or 0)
        self.events = [e for e in doc["episodes"] if e.get("level") == "event"]
        self.by_id = {e["id"]: e for e in doc["episodes"]}

    @classmethod
    def load(cls, pid: str, date: str) -> "Day":
        p = day_path(pid, date)
        if not p.exists():
            raise FileNotFoundError(f"No processed day for {pid} on {date} ({p})")
        return cls(json.loads(p.read_text(encoding="utf-8")))

    def clock(self, t: float) -> str:
        return (datetime.fromtimestamp(t, timezone.utc) + timedelta(minutes=self.tz)).strftime("%H:%M")

    def event(self, eid: str) -> dict | None:
        e = self.by_id.get(eid)
        return e if e and e.get("level") == "event" else None

    def brief(self, e: dict) -> dict:
        """One event, as the agent first sees it: no participant data beyond whether there is some."""
        rx = e.get("reaction", {})
        return {"id": e["id"], "time": f"{self.clock(e['start'])}-{self.clock(e['end'])}", "minutes": round((e["end"] - e["start"]) / 60),
                "title": e["title"].split(" · ")[0], "film": (e.get("film") or {}).get("title"), "summary": e.get("summary", ""),
                "has": [k for k in ("said", "face", "ratings", "heart_rate", "arousal_estimate", "mismatches") if k in rx]}


def load_profile(pid: str) -> dict:
    p = profile_path(pid)
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


def save_insight(pid: str, insight: dict) -> dict:
    """Adds one insight to the profile (survey re-imports keep it: they only replace baseline and traits)."""
    p = profile_path(pid)
    prof = load_profile(pid)
    prof["insights"] = [*prof.get("insights", []), insight][-C.AGENT_MAX_INSIGHTS:]
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(prof, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return prof
