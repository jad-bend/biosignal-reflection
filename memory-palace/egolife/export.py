"""Write an EgoLife person-day as a Memory Palace dataset (memory-palace/docs/DATA_FORMAT.md).

    data/datasets/egolife/manifest.json
    data/datasets/egolife/days/<person>/<date>.json
    data/datasets/egolife/media/<person>/<day>/<episode>_<k>.jpg    keyframes (480 px wide)

Episodes come from segment.py (English, generated); each carries its keyframes and the English
transcript lines spoken during it. Signals are simulated (signals.py) and labelled as such.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from datetime import date, timedelta

import numpy as np

from . import config as C
from .parse import transcript
from .signals import bins, simulate

SIGNALS = {
    "hr": {"label": "Heart rate (simulated)", "unit": "bpm", "source": "simulated from video: camera motion, speech", "digits": 1},
    "eda": {"label": "Skin conductance (simulated)", "unit": "µS", "source": "simulated from video: speech onsets, movement bursts", "digits": 3},
    "motion": {"label": "Camera motion", "unit": "a.u.", "source": "frame differences of the head-mounted camera", "digits": 2},
}


def day_date(day: str) -> str:
    return (date.fromisoformat(C.NOMINAL_DAY1) + timedelta(days=int(day.removeprefix("DAY")) - 1)).isoformat()


def day_start_unix(d: str) -> int:
    y, m, dd = (int(x) for x in d.split("-"))
    return int((np.datetime64(f"{y:04d}-{m:02d}-{dd:02d}T00:00:00") - np.datetime64("1970-01-01T00:00:00")) / np.timedelta64(1, "s")) - C.TZ_OFFSET_MIN * 60


def keyframes(person: str, day: str, ep_id: str, s0: float, s1: float, feats: dict, base: int) -> list[dict]:
    """KEYFRAMES_PER_EPISODE frames spread over the episode, each from the clip that covers that moment."""
    clips = sorted(((f["start_s"], f["seconds"], name) for name, f in feats.items()))
    out_dir = C.EXPORT / "media" / person / day
    out_dir.mkdir(parents=True, exist_ok=True)
    frames = []
    n = C.KEYFRAMES_PER_EPISODE
    for k in range(n):
        t = s0 + (s1 - s0) * (k + 0.5) / n
        start, secs, name = min(clips, key=lambda c: 0 if c[0] <= t < c[0] + c[1] else min(abs(c[0] - t), abs(c[0] + c[1] - t)))
        src = C.EGOLIFE / person / day / name
        if not src.exists():  # raw clips deleted after an earlier build: use the kept 360p copy
            src = C.INTERIM / "lowres" / person / day / name
        # `seconds` is rounded up, so stay 2 s inside the clip; if no frame comes out, try earlier.
        off = min(max(t - start, 0), max(secs - 2, 0))
        rel = f"media/{person}/{day}/{ep_id}_{k}.jpg"
        out = C.EXPORT / rel
        for o in (off, off / 2, 0.0):
            out.unlink(missing_ok=True)
            subprocess.run([C.ffmpeg(), "-v", "error", "-y", "-ss", f"{o:.2f}", "-i", str(src),
                            "-frames:v", "1", "-vf", f"scale='min({C.KEYFRAME_WIDTH},iw)':-2", "-q:v", "5", str(out)], check=False)
            if out.exists() and out.stat().st_size > 0:
                frames.append({"t": base + int(start + o), "src": rel, "caption": None})
                break
    return frames


def run(person: str, day: str, name: str, episodes: list[dict]) -> dict:
    d = day_date(day)
    base = day_start_unix(d)
    feats = json.loads((C.INTERIM / "video" / f"{person}_{day}.json").read_text(encoding="utf-8"))
    speech = transcript(person, day)
    sim = simulate(person, day)
    signals = {}
    for sid, spec in SIGNALS.items():
        smp = bins(sim[sid], base, spec["digits"])
        if smp:
            signals[sid] = {k: spec[k] for k in ("label", "unit", "source")} | {"simulated": sid != "motion", "samples": smp}

    shutil.rmtree(C.EXPORT / "media" / person / day, ignore_errors=True)  # keyframes of an earlier export
    out_eps = []
    for i, e in enumerate(sorted(episodes, key=lambda x: x["start_s"]), 1):
        ep_id = f"{person}_{day}_e{i:02d}"
        activity = e["title"].split(" · ")[0].strip()
        lines = [{"t": base + int(s["t0"]), "speaker": s["speaker"], "text": s["en"]}
                 for s in speech if s["en"] and e["start_s"] <= s["t0"] < e["end_s"]]
        out_eps.append({
            "id": ep_id,
            "start": base + int(e["start_s"]),
            "end": base + int(e["end_s"]),
            "title": e["title"],
            "summary": e["summary"],
            "summary_synthetic": True,
            "category": e["category"],
            "source": "recorded",
            "source_label": "Recorded (glasses)",
            "location": {"name": e["place"]} if e["place"] else None,
            "people": [{"name": p} for p in e["people"]],
            "alone": not e["people"],
            "activity": activity[:1].lower() + activity[1:],
            "tags": [e["category"], "recorded"],
            "video": {"src": None, "keyframes": keyframes(person, day, ep_id, e["start_s"], e["end_s"], feats, base)},
            "audio": {"src": None, "transcript": lines},
        })

    doc = {
        "date": d,
        "label": f"Day {int(day.removeprefix('DAY'))} (nominal date)",
        "participant_id": person,
        "tz_offset_min": C.TZ_OFFSET_MIN,
        "day_start": base,
        "episodes": out_eps,
        "signals": signals,
        "annotations": [],
    }
    (C.EXPORT / "days" / person).mkdir(parents=True, exist_ok=True)
    (C.EXPORT / "days" / person / f"{d}.json").write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")

    mf = C.EXPORT / "manifest.json"
    manifest = json.loads(mf.read_text(encoding="utf-8")) if mf.exists() else {
        "id": "egolife",
        "name": "EgoLife",
        "description": ("Egocentric video of six people sharing a house for a week (EgoLife, Yang et al. 2025), converted to "
                        "Memory Palace episodes. Episodes, titles and summaries are generated from the dataset's captions and "
                        "transcripts; body signals are SIMULATED from the video (EgoLife has no body sensors); dates are nominal "
                        "(EgoLife gives day numbers only)."),
        "synthetic": False,
        "signals_simulated": True,
        "dates_nominal": True,
        "citation": "Yang J. et al. EgoLife: Towards Egocentric Life Assistant. CVPR 2025. arXiv:2503.03803",
        "source": {"repository": "Hugging Face", "id": "lmms-lab/EgoLife", "license": "MIT"},
        "tz_offset_min": C.TZ_OFFSET_MIN,
        "devices": [{"kind": "glasses", "streams": ["camera", "microphone"]}],
        "device_label": "simulated from video",
        "signals": list(SIGNALS),
        "participants": [],
        "days": [],
        "generator": "memory-palace/egolife (tools/build_egolife.py)",
    }
    parts = {p["id"]: p for p in manifest["participants"]}
    p = parts.setdefault(person, {"id": person, "name": name, "has_physio": True, "physio_simulated": True, "days": []})
    p["days"] = sorted([x for x in p["days"] if x["date"] != d] + [{"date": d, "label": doc["label"], "episodes": len(out_eps), "has_physio": bool(signals)}],
                       key=lambda x: x["date"])
    manifest["participants"] = sorted(parts.values(), key=lambda x: x["id"])
    mf.write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return doc
