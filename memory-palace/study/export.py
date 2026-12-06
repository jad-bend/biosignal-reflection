"""Write a study participant as a Memory Palace dataset (memory-palace/docs/DATA_FORMAT.md).

    data/datasets/study/manifest.json
    data/datasets/study/days/<pid>/<date>.json
    data/datasets/study/media/<pid>/<recording>/<episode>_<k>.jpg   keyframes

Episodes come from the glasses' recordings (segment.py); body signals come from the watch, and are real
(not simulated). Movement is the watch's when there is one, otherwise the glasses' head motion.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from datetime import date, datetime, timedelta, timezone

import numpy as np

from egolife.signals import bins

from . import config as C
from . import watch as W

SIGNALS = {
    "hr": {"label": "Heart rate", "unit": "bpm", "source": "watch", "digits": 1},
    "eda": {"label": "Skin conductance", "unit": "µS", "source": "watch", "digits": 3},
    "motion": {"label": "Movement", "unit": "m/s²", "source": "watch accelerometer (spread within each second)", "digits": 3},
    "skin_temp": {"label": "Skin temperature", "unit": "°C", "source": "watch", "digits": 2},
}
HEAD_MOTION = {"label": "Head movement", "unit": "rad/s", "source": "glasses IMU (rotation speed)", "digits": 3}


def local_date(unix: float, tz: int) -> str:
    return (datetime.fromtimestamp(unix, timezone.utc) + timedelta(minutes=tz)).date().isoformat()


def day_start_unix(d: str, tz: int) -> int:
    y, m, dd = (int(x) for x in d.split("-"))
    return int(datetime(y, m, dd, tzinfo=timezone.utc).timestamp()) - tz * 60


def keyframes(pid: str, rec, meta: dict, ep_id: str, s0: float, s1: float) -> list[dict]:
    out_dir = C.EXPORT / "media" / pid / rec.name
    out_dir.mkdir(parents=True, exist_ok=True)
    frames = []
    for k in range(C.KEYFRAMES_PER_EPISODE):
        t = min(s0 + (s1 - s0) * (k + 0.5) / C.KEYFRAMES_PER_EPISODE, max(meta["duration_s"] - 1, 0))
        rel = f"media/{pid}/{rec.name}/{ep_id}_{k}.jpg"
        out = C.EXPORT / rel
        out.unlink(missing_ok=True)
        subprocess.run([C.ffmpeg(), "-v", "error", "-y", "-ss", f"{t:.2f}", "-i", str(rec / "video.mp4"), "-frames:v", "1",
                        "-vf", f"scale='min({C.KEYFRAME_WIDTH},iw)':-2", "-q:v", "5", str(out)], check=False)
        if out.exists() and out.stat().st_size > 0:
            frames.append({"t": int(meta["start_unix"] + t), "src": rel, "caption": None})
    return frames


def run(pid: str, recs: list[dict], watch: dict, tz_override: int | None = None) -> list[dict]:
    """recs: [{dir, meta, asr, episodes}]. Returns the day documents written."""
    shutil.rmtree(C.EXPORT / "media" / pid, ignore_errors=True)
    shutil.rmtree(C.EXPORT / "days" / pid, ignore_errors=True)
    days: dict[str, list[dict]] = {}
    head: dict[str, np.ndarray] = {}
    tz_of: dict[str, int] = {}
    for r in sorted(recs, key=lambda r: r["meta"]["start_unix"]):
        meta, rec = r["meta"], r["dir"]
        tz = meta.get("tz_offset_min", C.tz_offset_min(meta["start_unix"], tz_override))
        for i, e in enumerate(r["episodes"], 1):
            start = meta["start_unix"] + e["start_s"]
            d = local_date(start, tz)
            tz_of.setdefault(d, tz)
            ep_id = f"{pid}_{rec.name[:12]}_e{i:02d}"
            lines = [{"t": int(meta["start_unix"] + s["t0"]), "speaker": "", "text": s.get("en") or s["text"]}
                     for s in r["asr"].get("segments", []) if e["start_s"] <= s["t0"] < e["end_s"]]
            activity = e["title"].split(" · ")[0].strip()
            days.setdefault(d, []).append({
                "id": ep_id,
                "start": int(start),
                "end": int(meta["start_unix"] + e["end_s"]),
                "title": e["title"],
                "summary": e["summary"],
                "summary_synthetic": True,
                "category": e["category"],
                "source": "recorded",
                "source_label": "Recorded (glasses)",
                "location": {"name": e["place"]} if e.get("place") else None,
                "people": [{"name": p} for p in e.get("people", [])],
                "alone": not e.get("people"),
                "activity": activity[:1].lower() + activity[1:],
                "tags": [e["category"], "recorded"] + (["needs_review"] if e.get("needs_review") else []),
                "recording": rec.name,
                "video": {"src": None, "keyframes": keyframes(pid, rec, meta, ep_id, e["start_s"], e["end_s"])},
                "audio": {"src": None, "transcript": lines},
            })
        # head motion from the glasses, per local day
        motion = json.loads((rec / "motion.json").read_text(encoding="utf-8")) if (rec / "motion.json").exists() else {}
        for s, v in enumerate(motion.get("head_rotation_rad_s", [])):
            if v is None:
                continue
            u = int(meta["start_unix"]) + s
            d = local_date(u, tz)
            tz_of.setdefault(d, tz)
            arr = head.setdefault(d, np.full(86400, np.nan))
            k = u - day_start_unix(d, tz)
            if 0 <= k < 86400:
                arr[k] = v

    # days with at least an hour of watch heart rate count too, even without recordings
    if "hr" in watch:
        t, _ = watch["hr"]
        # the recordings' time zone (the participant was there), else the override, else this machine's
        tz = tz_override if tz_override is not None else (max(set(tz_of.values()), key=list(tz_of.values()).count) if tz_of
                                                           else C.tz_offset_min(float(t[0])) if len(t) else 0)
        for d, n in zip(*np.unique([local_date(float(x), tz) for x in t], return_counts=True)) if len(t) else []:
            if n >= 3600:
                tz_of.setdefault(str(d), tz)

    docs = []
    for d in sorted(tz_of):
        tz = tz_of[d]
        base = day_start_unix(d, tz)
        signals = {}
        for sid, spec in SIGNALS.items():
            if sid in watch:
                smp = bins(W.on_day(watch[sid], base), base, spec["digits"])
                if smp:
                    signals[sid] = {k: spec[k] for k in ("label", "unit", "source")} | {"simulated": False, "samples": smp}
        if d in head:
            smp = bins(head[d], base, HEAD_MOTION["digits"])
            if smp:
                entry = {k: HEAD_MOTION[k] for k in ("label", "unit", "source")} | {"simulated": False, "samples": smp}
                signals["head_motion"] = entry
                if "motion" not in signals:  # no watch: the app's movement lane shows head movement
                    signals["motion"] = entry
        eps = sorted(days.get(d, []), key=lambda e: e["start"])
        doc = {"date": d, "label": date.fromisoformat(d).strftime("%a %d %b"), "participant_id": pid, "tz_offset_min": tz,
               "day_start": base, "episodes": eps, "signals": signals, "annotations": []}
        (C.EXPORT / "days" / pid).mkdir(parents=True, exist_ok=True)
        (C.EXPORT / "days" / pid / f"{d}.json").write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
        docs.append(doc)

    mf = C.EXPORT / "manifest.json"
    manifest = json.loads(mf.read_text(encoding="utf-8")) if mf.exists() else {
        "id": "study",
        "name": "Field study",
        "description": ("Study participants' own recordings: Aria glasses (video, audio, head motion) and a Samsung watch "
                        "(heart rate, skin conductance, movement). Episodes, titles and summaries are generated locally "
                        "from the glasses' recordings and checked by a researcher."),
        "synthetic": False,
        "signals_simulated": False,
        "dates_nominal": False,
        "devices": [{"kind": "glasses", "model": "Project Aria Gen 1", "streams": ["camera", "microphones", "imu"]},
                    {"kind": "watch", "model": "Samsung Galaxy Watch", "streams": ["hr", "eda", "skin_temp", "accel"]}],
        "device_label": "Samsung watch + Aria glasses",
        "signals": list(SIGNALS) + ["head_motion"],
        "participants": [],
        "days": [],
        "generator": "memory-palace/study (tools/build_study.py)",
    }
    parts = {p["id"]: p for p in manifest["participants"]}
    parts[pid] = {"id": pid, "name": pid, "has_physio": "hr" in watch, "physio_simulated": False,
                  "days": [{"date": x["date"], "label": x["label"], "episodes": len(x["episodes"]), "has_physio": "hr" in x["signals"]} for x in docs]}
    manifest["participants"] = sorted(parts.values(), key=lambda p: p["id"])
    C.EXPORT.mkdir(parents=True, exist_ok=True)
    mf.write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return docs
