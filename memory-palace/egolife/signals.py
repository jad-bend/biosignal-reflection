"""Simulated body signals for an EgoLife day (EgoLife has no body sensors).

Built per second from what the recording does contain, so the trace follows the day's events:
- heart rate: resting level + camera motion (moving around) + the wearer speaking + others talking
  nearby + a slow drift + noise;
- skin conductance: slow tonic level + short responses when the wearer starts speaking after a
  silence or starts moving abruptly;
- movement: the camera-motion index itself (arbitrary units).
Everything is seeded per person-day, and labelled "simulated" wherever it is shown.
"""

from __future__ import annotations

import hashlib
import json

import numpy as np

from . import config as C
from .parse import transcript

DAY = 86400


def _smooth(x: np.ndarray, win: int) -> np.ndarray:
    """Moving mean over `win` seconds, ignoring NaN (NaN stays NaN)."""
    ok = np.isfinite(x)
    k = np.ones(win)
    num = np.convolve(np.where(ok, x, 0.0), k, mode="same")
    den = np.convolve(ok.astype(float), k, mode="same")
    out = np.where(den > 0, num / np.maximum(den, 1), np.nan)
    return np.where(ok, out, np.nan)


def per_second(person: str, day: str) -> dict[str, np.ndarray]:
    feats = json.loads((C.INTERIM / "video" / f"{person}_{day}.json").read_text(encoding="utf-8"))
    motion = np.full(DAY, np.nan)
    loud = np.full(DAY, np.nan)
    for f in feats.values():
        s0 = int(round(f["start_s"]))
        for i, (m, ld) in enumerate(zip(f["motion"], f["loudness_db"])):
            if 0 <= s0 + i < DAY:
                if m is not None:
                    motion[s0 + i] = m
                if ld is not None:
                    loud[s0 + i] = ld
    me, others = np.zeros(DAY), np.zeros(DAY)
    for t in transcript(person, day):
        a, b = int(t["t0"]), max(int(t["t0"]) + 1, int(np.ceil(t["t1"])))
        (me if t["speaker"].lower() == person.split("_")[1].lower() else others)[a:b] = 1
    return {"motion": motion, "loudness": loud, "me_speaking": me, "others_speaking": others}


def simulate(person: str, day: str) -> dict[str, np.ndarray]:
    x = per_second(person, day)
    rng = np.random.default_rng(int(hashlib.sha256(f"{person}|{day}".encode()).hexdigest()[:8], 16))
    rec = np.isfinite(x["motion"])
    m = x["motion"]
    med = np.nanmedian(m)
    mad = np.nanmedian(np.abs(m - med)) * 1.4826 or 1.0
    mz = np.clip((m - med) / mad, -1.5, 5)
    act = _smooth(mz, 20)
    talk = _smooth(np.where(rec, x["me_speaking"], np.nan), 30)
    near = _smooth(np.where(rec, x["others_speaking"], np.nan), 60)
    t = np.arange(DAY)
    drift = 2.5 * np.sin(2 * np.pi * t / (3 * 3600) + rng.uniform(0, 2 * np.pi))
    noise = np.zeros(DAY)
    for i in range(1, DAY):  # AR(1): heart rate wanders a little on its own
        noise[i] = 0.97 * noise[i - 1] + rng.normal(0, 0.35)
    hr = 66 + 4.5 * np.clip(act, -1, 4) + 8 * np.nan_to_num(talk) + 3 * np.nan_to_num(near) + drift + noise
    hr = np.where(rec, np.clip(hr, 50, 150), np.nan)

    # skin conductance: tonic level + phasic responses (rise ~2 s, decay ~12 s)
    tonic = 0.45 + 0.12 * np.sin(2 * np.pi * t / (5 * 3600) + rng.uniform(0, 2 * np.pi)) + 0.08 * np.nan_to_num(_smooth(np.clip(mz, 0, 5), 600)) / 5
    events = np.zeros(DAY)
    sp = x["me_speaking"]
    silent = np.convolve(sp, np.ones(15), mode="full")[:DAY] == 0  # no speech in the 15 s before
    onsets = np.flatnonzero((sp[1:] == 1) & (sp[:-1] == 0) & silent[:-1]) + 1
    for o in onsets:
        if rng.random() < 0.7:
            events[o] += rng.uniform(0.05, 0.22)
    bursts = np.flatnonzero((np.nan_to_num(mz[1:]) > 3.5) & (np.nan_to_num(mz[:-1]) <= 3.5)) + 1
    for o in bursts:
        if rng.random() < 0.5:
            events[o] += rng.uniform(0.04, 0.15)
    kt = np.arange(60)
    kernel = (1 - np.exp(-kt / 2.0)) * np.exp(-kt / 12.0)
    kernel /= kernel.max()
    eda = tonic + np.convolve(events, kernel)[:DAY] + rng.normal(0, 0.004, DAY)
    eda = np.where(rec, np.clip(eda, 0.05, None), np.nan)
    return {"hr": hr, "eda": eda, "motion": np.where(rec, m, np.nan)}


def bins(series: np.ndarray, day_start_unix: int, digits: int) -> list[list[float]]:
    """30 s means as [[t_unix (bin middle), value]], only bins with a third of their seconds present."""
    out = []
    for b in range(DAY // C.EXPORT_BIN_S):
        seg = series[b * C.EXPORT_BIN_S:(b + 1) * C.EXPORT_BIN_S]
        ok = np.isfinite(seg)
        if ok.sum() >= C.EXPORT_BIN_S / 3:
            out.append([day_start_unix + b * C.EXPORT_BIN_S + C.EXPORT_BIN_S // 2, round(float(seg[ok].mean()), digits)])
    return out
