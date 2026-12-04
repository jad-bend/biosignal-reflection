"""Export processed episodes to the Memory Palace dataset format (docs/DATA_FORMAT.md).

    data/datasets/dapper/manifest.json                 participants -> days
    data/datasets/dapper/days/<pid>/<YYYY-MM-DD>.json  one participant-day

Times become unix seconds; tz_offset_min = 480 keeps them displayed in Shanghai local time.
Signals are EXPORT_BIN_S means of *valid* 1 Hz samples (HR > 40, GSR above the floor);
movement = |motion - g|. The 1 Hz originals stay in dapper/interim/physio/.
"""

from __future__ import annotations

import json
import shutil
from collections import defaultdict

import pandas as pd

from . import config as C
from .labels import PEOPLE_DISPLAY, PLACE_SHORT, palace_category

SIGNALS = {
    "hr": {"label": "Heart rate", "unit": "bpm", "source": "PPG (wristband)", "col": "hr", "valid": "hr_valid", "digits": 1},
    "eda": {"label": "Skin conductance", "unit": "µS", "source": "GSR (wristband)", "col": "gsr", "valid": "gsr_valid", "digits": 3},
    "motion": {"label": "Movement", "unit": "m/s²", "source": "accelerometer (|RMS - g|)", "col": "motion_dyn", "valid": None, "digits": 2},
}
SOURCE_LABEL = {"drm": "Recalled + check-in", "drm_unmatched": "Recalled only", "esm_only": "Check-in, not recalled"}


def epoch(ts: str | pd.Timestamp) -> int:
    """Naive Shanghai local time -> unix seconds."""
    t = pd.Timestamp(ts)
    return int(t.value // 10**9) - C.TZ_OFFSET_MIN * 60


def binned(df: pd.DataFrame, spec: dict, day_start: pd.Timestamp) -> list[list[float]]:
    d = df if spec["valid"] is None else df[df[spec["valid"]]]
    if d.empty:
        return []
    secs = ((d.time - day_start).dt.total_seconds() // C.EXPORT_BIN_S).astype(int)
    g = d[spec["col"]].groupby(secs)
    m, n = g.mean(), g.size()
    m = m[n >= C.EXPORT_BIN_S / 3]  # need a third of the bin to be valid
    base = epoch(day_start)
    return [[base + int(b) * C.EXPORT_BIN_S + C.EXPORT_BIN_S // 2, round(float(v), spec["digits"])] for b, v in m.items()]


def palace_episode(e: dict) -> dict:
    ctx = e["context"] or {}
    place, act, people = ctx.get("place"), ctx.get("activity_type"), ctx.get("people")
    mom, rec = e["emotion_momentary"], e["emotion_recalled"]
    v = (mom or rec or {}).get("valence")
    out = {
        "id": e["episode_id"],
        "start": epoch(e["start"]),
        "end": epoch(e["end"]),
        "title": e["title"],
        "summary": e["description"],
        "summary_synthetic": e["description_synthetic"],
        "category": palace_category(place, act) if e["source"] != "drm_unmatched" else "uncategorized",
        "source": e["source"],
        "source_label": SOURCE_LABEL[e["source"]],
        "location": {"name": PLACE_SHORT.get(place, place), "kind": place} if place else None,
        "people": [{"name": PEOPLE_DISPLAY[p][0], "relation": p} for p in (people or []) if p in PEOPLE_DISPLAY],
        "alone": bool(people) and all(p == "self" for p in people),
        "activity": act,
        "tags": [t for t in (act, SOURCE_LABEL[e["source"]].lower()) if t],
        "emotion_momentary": mom,
        "emotion_recalled": rec,
        "recall_gap": e["recall_gap"],
        "physio": {k: x for k, x in (e["physio"] or {}).items() if k != "series_path"} or None,
        "flags": e.get("flags"),
    }
    if v is not None:  # 1..5 -> -1..1, for the app's generic valence display
        out["self_report"] = {"valence": (v - 3) / 2, "source": "esm" if mom else "drm"}
    return out


def run() -> None:
    eps = [json.loads(line) for line in (C.PROCESSED / "episodes.jsonl").open(encoding="utf-8")]
    days = [json.loads(line) for line in (C.PROCESSED / "days.jsonl").open(encoding="utf-8")]
    by_id = {e["episode_id"]: e for e in eps}
    out = C.PALACE_EXPORT
    if out.exists():
        shutil.rmtree(out)
    (out / "days").mkdir(parents=True)

    per_pid: dict[str, list[dict]] = defaultdict(list)
    for d in days:
        per_pid[d["participant_id"]].append(d)

    participants = []
    for pid in sorted(per_pid):
        ppath = C.INTERIM / "physio" / f"{pid}.parquet"
        phys = pd.read_parquet(ppath) if ppath.exists() else None
        (out / "days" / pid).mkdir()
        pdays = []
        for d in sorted(per_pid[pid], key=lambda x: x["date"]):
            day_start = pd.Timestamp(d["date"])
            signals = {}
            if phys is not None:
                sl = phys[(phys.time >= day_start) & (phys.time < day_start + pd.Timedelta(days=1))]
                for sid, spec in SIGNALS.items():
                    smp = binned(sl, spec, day_start)
                    if smp:
                        signals[sid] = {k: spec[k] for k in ("label", "unit", "source")} | {"samples": smp}
            label = f"{d['weekday']} · batch {d['batch']}"
            doc = {
                "date": d["date"],
                "label": label,
                "participant_id": pid,
                "tz_offset_min": C.TZ_OFFSET_MIN,
                "day_start": epoch(day_start),
                "episodes": sorted((palace_episode(by_id[i]) for i in d["episode_ids"]), key=lambda x: (x["start"], x["end"])),
                "signals": signals,
                "annotations": [],
                "counts": d["counts"],
            }
            (out / "days" / pid / f"{d['date']}.json").write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
            pdays.append({"date": d["date"], "label": label, "episodes": len(d["episode_ids"]), "counts": d["counts"],
                          "has_physio": bool(signals)})
        participants.append({"id": pid, "batch": int(pid[0]), "has_physio": phys is not None, "days": pdays})

    manifest = {
        "id": "dapper",
        "name": "DAPPER (142 students, 5 days)",
        "description": ("Real ambulatory data from Shui et al. (2021), Scientific Data 8:161: in-the-moment check-ins (ESM), "
                        "end-of-day recall (DRM) and wristband heart rate, skin conductance and movement. Event "
                        "descriptions are synthetic templates; the original texts were withheld by the authors."),
        "synthetic": False,
        "citation": "Shui X. et al. A dataset of daily ambulatory psychological and physiological recording for emotion "
                    "research. Sci Data 8, 161 (2021). doi:10.1038/s41597-021-00945-4",
        "tz_offset_min": C.TZ_OFFSET_MIN,
        "devices": [{"kind": "watch", "streams": ["hr", "eda", "motion"]}],
        "signals": list(SIGNALS),
        "modalities": ["esm", "drm", "wristband"],
        "participants": participants,
        "days": [],
        "generator": "memory-palace/dapper/export_palace.py",
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
