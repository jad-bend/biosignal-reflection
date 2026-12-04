"""Dataset store: file datasets (data/datasets/<id>/) + live recording sources.

File dataset layout (docs/DATA_FORMAT.md):
    data/datasets/<id>/manifest.json
    data/datasets/<id>/days/<YYYY-MM-DD>.json            single-person dataset
    data/datasets/<id>/days/<participant>/<YYYY-MM-DD>.json   when the manifest lists "participants"
    data/datasets/<id>/media/...            (keyframes, audio/video clips; referenced by day files)
"""

from __future__ import annotations

import json
import re
from datetime import date
from pathlib import Path
from typing import Any

from .recordings import load_recording_day, recording_days

PARTICIPANT_ID = re.compile(r"^[A-Za-z0-9_-]{1,32}$")

RECORDING_SOURCES: dict[str, dict[str, Any]] = {
    "rec-ring": {
        "dir": "ring",
        "name": "My ring (live recordings)",
        "description": "Continuous heart rate streamed from the SY15-B ring. Biosignals only: no camera or audio.",
        "device": "ring",
    },
}


class DatasetError(LookupError):
    pass


class DatasetStore:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.datasets_dir = data_dir / "datasets"
        self.recordings_dir = data_dir / "recordings"

    def recording_root(self, ds_id: str) -> Path:
        return self.recordings_dir / RECORDING_SOURCES[ds_id]["dir"]

    def _manifests(self) -> list[dict[str, Any]]:
        out = []
        for mf in sorted(self.datasets_dir.glob("*/manifest.json")):
            try:
                m = json.loads(mf.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            m.setdefault("id", mf.parent.name)
            if not m.get("days") and not m.get("participants"):
                m["days"] = [{"date": p.stem} for p in sorted((mf.parent / "days").glob("*.json"))]
            m["kind"] = "dataset"
            out.append(m)
        return out

    def list(self) -> list[dict[str, Any]]:
        items = self._manifests()
        today = date.today().isoformat()
        for ds_id, src in RECORDING_SOURCES.items():
            days = recording_days(self.recording_root(ds_id))
            if today not in days:
                days.append(today)  # live view: today is always available
            items.append({
                "id": ds_id,
                "kind": "recording",
                "name": src["name"],
                "description": src["description"],
                "devices": [{"kind": src["device"], "streams": ["hr"]}],
                "live": True,
                "days": [{"date": d} for d in sorted(days)],
            })
        return items

    def day(self, ds_id: str, day: str, participant: str | None = None) -> dict[str, Any] | Path:
        """Recording days are built on the fly; dataset days are returned as a file path."""
        try:
            date.fromisoformat(day)
        except ValueError as e:
            raise DatasetError(f"bad date {day!r}") from e
        if ds_id in RECORDING_SOURCES:
            return load_recording_day(self.recording_root(ds_id), day)
        days_dir = self.datasets_dir / ds_id / "days"
        if participant:
            if not PARTICIPANT_ID.match(participant):
                raise DatasetError(f"bad participant {participant!r}")
            days_dir = days_dir / participant
        path = days_dir / f"{day}.json"
        if not _inside(path, self.datasets_dir) or not path.is_file():
            raise DatasetError(f"no day {day} in dataset {ds_id}")
        return path

    def media(self, ds_id: str, rel: str) -> Path:
        base = self.datasets_dir / ds_id
        path = (base / rel).resolve()
        if not _inside(path, base) or not path.is_file():
            raise DatasetError(f"no media {rel}")
        return path


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False
