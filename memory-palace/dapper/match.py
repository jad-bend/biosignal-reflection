"""Step 6: match DRM events to ESM reports (same participant, overlapping time) -> recall gaps.

Matching rule: an ESM window [window_start, window_end] matches a DRM event [start_dt, end_dt]
when they overlap by > 0 seconds. A zero-length DRM event (start == end) matches a window that
contains that instant. Every match is kept in interim/pairs.parquet with overlap_min.

Per DRM event, the *best* match = largest overlap; ties -> the ESM report whose window end is
closest to the event's midpoint, then the earliest. Its ratings become emotion_momentary and its
place/people/activity become the event's context (context_source = "esm_overlap").

answer_inside_event marks the stricter subset where the ESM answer time itself falls inside the
DRM event (this reproduces prior work's ~1,561 pairs; see reports/validation.md).

Deltas are DRM - ESM (recalled minus momentary). Flags (thresholds in config.py):
  amplified_negative: na_delta >= AMPLIFY_NA or valence_delta <= AMPLIFY_VALENCE
  amplified_arousal:  arousal_delta >= AMPLIFY_AROUSAL
  softened:           na_delta <= -AMPLIFY_NA or valence_delta >= -AMPLIFY_VALENCE (reverse of amplified_negative)
  dampened_arousal:   arousal_delta <= -AMPLIFY_AROUSAL (reverse of amplified_arousal; extra, for symmetry)
"""

from __future__ import annotations

import pandas as pd

from . import config as C
from .labels import PANAS_ITEMS

DELTA_FIELDS = ["valence", "arousal", "pa", "na", *PANAS_ITEMS]


def overlap_seconds(a0: pd.Timestamp, a1: pd.Timestamp, b0: pd.Timestamp, b1: pd.Timestamp) -> float:
    return (min(a1, b1) - max(a0, b0)).total_seconds()


def is_match(ws: pd.Timestamp, we: pd.Timestamp, s: pd.Timestamp, e: pd.Timestamp) -> bool:
    if s == e:  # zero-length recalled event: inside the window
        return ws <= s <= we
    return overlap_seconds(ws, we, s, e) > 0


def flags(d: dict) -> dict:
    return {
        "amplified_negative": bool(d["na"] >= C.AMPLIFY_NA or d["valence"] <= C.AMPLIFY_VALENCE),
        "amplified_arousal": bool(d["arousal"] >= C.AMPLIFY_AROUSAL),
        "softened": bool(d["na"] <= -C.AMPLIFY_NA or d["valence"] >= -C.AMPLIFY_VALENCE),
        "dampened_arousal": bool(d["arousal"] <= -C.AMPLIFY_AROUSAL),
    }


def pairs(esm: pd.DataFrame, drm: pd.DataFrame) -> pd.DataFrame:
    rows = []
    esm_by = {pid: g for pid, g in esm.groupby("participant_id")}
    for ev in drm.itertuples(index=False):
        g = esm_by.get(ev.participant_id)
        if g is None:
            continue
        cand = g[(g.window_end >= ev.start_dt) & (g.window_start <= ev.end_dt)]
        for r in cand.itertuples(index=False):
            if not is_match(r.window_start, r.window_end, ev.start_dt, ev.end_dt):
                continue
            mid = ev.start_dt + (ev.end_dt - ev.start_dt) / 2
            row = {
                "event_id": ev.event_id, "esm_id": r.esm_id, "participant_id": ev.participant_id,
                "overlap_min": max(0.0, overlap_seconds(r.window_start, r.window_end, ev.start_dt, ev.end_dt)) / 60,
                "tie_dist_s": abs((r.window_end - mid).total_seconds()),
                # stricter rule used by prior work (~1,561 pairs): the ESM answer time is inside the event
                "answer_inside_event": bool(ev.start_dt <= r.start_time <= ev.end_dt),
                "esm_start_time": r.start_time,
            }
            for f in DELTA_FIELDS:
                row[f"{f}_delta"] = float(getattr(ev, f)) - float(getattr(r, f))
            row.update(flags({f: row[f"{f}_delta"] for f in ("na", "valence", "arousal")}))
            rows.append(row)
    p = pd.DataFrame(rows)
    if p.empty:
        return p
    p = p.sort_values(["event_id", "overlap_min", "tie_dist_s", "esm_start_time"], ascending=[True, False, True, True])
    p["is_best"] = ~p.duplicated("event_id")
    return p.reset_index(drop=True)


def run(esm: pd.DataFrame, drm: pd.DataFrame) -> pd.DataFrame:
    p = pairs(esm, drm)
    p.to_parquet(C.INTERIM / "pairs.parquet", index=False)
    return p
