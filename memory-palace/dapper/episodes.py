"""Step 7: assemble Memory Palace episodes -> processed/episodes.jsonl + processed/days.jsonl.

source = "drm"            recalled event with >= 1 overlapping ESM report (momentary + recalled)
         "drm_unmatched"  recalled event with no overlapping ESM report (recalled only, no context)
         "esm_only"       ESM report no recalled event overlaps (a moment the person did not recall)
"""

from __future__ import annotations

import json
import math

import numpy as np
import pandas as pd

from . import config as C
from . import describe as D
from .labels import PANAS_ITEMS
from .windows import FEATURES


def clean(v):
    """JSON-safe: numpy scalars -> python, NaN -> None, Timestamps -> ISO."""
    if isinstance(v, dict):
        return {k: clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple, np.ndarray)):
        return [clean(x) for x in v]
    if isinstance(v, (pd.Timestamp,)):
        return v.isoformat()
    if isinstance(v, (np.bool_,)):
        return bool(v)
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (float, np.floating)):
        return None if math.isnan(v) else round(float(v), 4)
    if v is pd.NA or v is pd.NaT:
        return None
    return v


def emotion(row) -> dict:
    return {
        "valence": row.valence, "arousal": row.arousal, "pa": row.pa, "na": row.na,
        "panas": {k: getattr(row, k) for k in PANAS_ITEMS},
    }


def physio(feats: pd.Series | None, pid: str) -> dict | None:
    if feats is None or not feats.get("has_physio", False):
        return None
    d = {k: feats.get(k) for k in FEATURES}
    d["series_path"] = f"dapper/interim/physio/{pid}.parquet"
    return d


def build(esm: pd.DataFrame, drm: pd.DataFrame, pairs: pd.DataFrame,
          esm_phys: pd.DataFrame, drm_phys: pd.DataFrame) -> tuple[list[dict], list[dict]]:
    esm_i = esm.set_index("esm_id")
    ep_i = esm_phys.set_index("esm_id")
    dp_i = drm_phys.set_index("event_id")
    by_event = {eid: g for eid, g in pairs.groupby("event_id")} if not pairs.empty else {}
    matched_esm = set(pairs.esm_id) if not pairs.empty else set()
    episodes: list[dict] = []

    for ev in drm.itertuples(index=False):
        g = by_event.get(ev.event_id)
        if g is not None:
            best = g[g.is_best].iloc[0]
            r = esm_i.loc[best.esm_id]
            context = {"place": r.place, "people": list(r.people), "activity_type": r.activity_type,
                       "context_source": "esm_overlap"}
            mom = {**emotion(r), "esm_ids": list(g.esm_id), "best_esm_id": best.esm_id,
                   "overlap_min": best.overlap_min}
            gap = {"valence": best.valence_delta, "arousal": best.arousal_delta, "pa": best.pa_delta,
                   "na": best.na_delta, "panas": {k: best[f"{k}_delta"] for k in PANAS_ITEMS},
                   "amplified_negative": best.amplified_negative, "amplified_arousal": best.amplified_arousal,
                   "softened": best.softened, "dampened_arousal": best.dampened_arousal}
            source = "drm"
        else:
            context = {"place": None, "people": None, "activity_type": None, "context_source": None}
            mom, gap, source = None, None, "drm_unmatched"
        episodes.append({
            "episode_id": f"{ev.participant_id}_{ev.night_date}_drm_{ev.event_n:02d}",
            "participant_id": ev.participant_id,
            "date": ev.night_date,
            "start": ev.start_dt, "end": ev.end_dt,
            "source": source,
            "drm_event_id": ev.event_id,
            "flags": {"early_morning": ev.early_morning, "zero_length": ev.zero_length},
            "context": context,
            "emotion_momentary": mom,
            "emotion_recalled": emotion(ev),
            "recall_gap": gap,
            "physio": physio(dp_i.loc[ev.event_id] if ev.event_id in dp_i.index else None, ev.participant_id),
            "title": D.title(context["place"], context["activity_type"], source),
            "description": D.describe(ev.start_dt, ev.end_dt, context["place"], context["people"], context["activity_type"]),
            "description_synthetic": True,
        })

    for r in esm.itertuples(index=False):
        if r.esm_id in matched_esm:
            continue
        context = {"place": r.place, "people": list(r.people), "activity_type": r.activity_type, "context_source": "esm"}
        episodes.append({
            "episode_id": r.esm_id,
            "participant_id": r.participant_id,
            "date": r.date,
            "start": r.window_start, "end": r.window_end,
            "source": "esm_only",
            "esm_id": r.esm_id,
            "flags": {"early_morning": r.window_start.hour < C.EARLY_MORNING_HOUR, "zero_length": False},
            "context": context,
            "emotion_momentary": {**emotion(r), "esm_ids": [r.esm_id], "best_esm_id": r.esm_id, "overlap_min": None},
            "emotion_recalled": None,
            "recall_gap": None,
            "physio": physio(ep_i.loc[r.esm_id] if r.esm_id in ep_i.index else None, r.participant_id),
            "title": D.title(r.place, r.activity_type, "esm_only"),
            "description": D.describe(r.window_start, r.window_end, r.place, list(r.people), r.activity_type),
            "description_synthetic": True,
        })

    episodes.sort(key=lambda e: (e["participant_id"], e["date"], e["start"], e["end"], e["episode_id"]))
    episodes = [clean(e) for e in episodes]

    days: dict[tuple[str, str], dict] = {}
    for e in episodes:
        k = (e["participant_id"], e["date"])
        d = days.setdefault(k, {"participant_id": k[0], "date": k[1], "batch": int(k[0][0]),
                                "weekday": pd.Timestamp(k[1]).day_name(), "episode_ids": [],
                                "counts": {"drm": 0, "drm_unmatched": 0, "esm_only": 0}})
        d["episode_ids"].append(e["episode_id"])
        d["counts"][e["source"]] += 1
    return episodes, [days[k] for k in sorted(days)]


def add_physio_hours(days: list[dict]) -> None:
    hours: dict[tuple[str, str], float] = {}
    for p in (C.INTERIM / "physio").glob("*.parquet"):
        df = pd.read_parquet(p, columns=["date"])
        for date, n in df.date.value_counts().items():
            hours[(p.stem, date)] = n / 3600
    for d in days:
        h = hours.get((d["participant_id"], d["date"]), 0.0)
        d["physio_hours"] = round(h, 2)
        d["has_physio"] = h > 0


def run(esm, drm, pairs, esm_phys, drm_phys) -> tuple[list[dict], list[dict]]:
    episodes, days = build(esm, drm, pairs, esm_phys, drm_phys)
    add_physio_hours(days)
    C.PROCESSED.mkdir(parents=True, exist_ok=True)
    with (C.PROCESSED / "episodes.jsonl").open("w", encoding="utf-8") as fh:
        for e in episodes:
            fh.write(json.dumps(e, ensure_ascii=False) + "\n")
    with (C.PROCESSED / "days.jsonl").open("w", encoding="utf-8") as fh:
        for d in days:
            fh.write(json.dumps(d, ensure_ascii=False) + "\n")
    (C.PROCESSED / "description_meta.json").write_text(json.dumps(D.META, indent=2, ensure_ascii=False), encoding="utf-8")
    return episodes, days
