"""What the single agent reads: the participant's processed uploads (data/datasets/pilot/days/<pid>/<date>.json, written by
pilot/process.py; a reflection draws on every film not yet reflected on, whichever upload it came in), the participant's profile (profiles/<pid>.json: the baseline survey, and the insights earlier reflections saved)."""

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

    @classmethod
    def load_all(cls, pid: str) -> "Day":
        """Every processed upload of the participant as one (all times are unix seconds, so they merge as they are)."""
        paths = sorted((C.EXPORT / "days" / pid).glob("*.json")) if pid and "/" not in pid and "\\" not in pid else []
        if not paths:
            raise FileNotFoundError(f"No processed films for {pid} ({C.EXPORT / 'days' / str(pid)})")
        return cls(merge([json.loads(p.read_text(encoding="utf-8")) for p in paths]))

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
                "has": [k for k in ("said", "others_said", "face", "ratings", "heart_rate", "arousal_estimate", "mismatches") if k in rx],
                **({"watched_with": e["film"]["watched_with"]} if (e.get("film") or {}).get("watched_with") else {})}


def merge(docs: list[dict]) -> dict:
    """Several day documents as one: episodes, ratings and mismatches together, each signal's and the emotion estimate's
    samples in time order (the latest upload's model details are kept)."""
    if len(docs) == 1:
        return docs[0]
    out = {**docs[-1], "date": docs[-1]["date"], "dates": [d["date"] for d in docs]}
    for k in ("episodes", "labels", "mismatches", "annotations"):
        out[k] = [x for d in docs for x in d.get(k) or []]
    signals: dict = {}
    for d in docs:
        for sid, s in (d.get("signals") or {}).items():
            signals.setdefault(sid, {**s, "samples": []})["samples"] += s.get("samples") or []
    for s in signals.values():
        s["samples"].sort(key=lambda x: x[0])
    out["signals"] = signals
    ests = [d["emotion_est"] for d in docs if (d.get("emotion_est") or {}).get("samples")]
    if ests:
        out["emotion_est"] = {**ests[-1], "samples": sorted((x for e in ests for x in e["samples"]), key=lambda x: x[0])}
    return out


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
