"""Arousal (and valence) per minute from the body, with the 7-class emotion models trained in biosignal-live/model
(logistic regression on HR and HRV over a trailing 5-minute window; EmoWatch + K-EmoPhone, tested on WESAD).

    PPG (Biosignal Live's ppg.csv, 25 Hz raw optical counts) -> beats (pilot/hrv.py) -> one feature row per minute
    -> each feature normalised for this person: (x - median) / IQR over all of the day's minutes (no labels used)
    -> the model's 7 class probabilities -> expected rating on its -3..+3 scale -> the app's 1-5

The weights are not in git (EmoWatch is unpublished): copy biosignal-live/model/models/{arousal,valence}_7class.lr.json
to config.EMOTION_MODELS_DIR. Without them the step is skipped and nothing else changes.

How far to trust it is in config.EMOTION_ACCURACY and goes with every estimate: arousal is a little better than chance
across people, valence is at chance (so the app's valence comes from the person's own ratings only).
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from . import config as C
from . import hrv as H
from . import watch as W


class LRModel:
    """biosignal-live/model/lr_model.py, prediction only."""

    def __init__(self, path: Path):
        j = json.loads(Path(path).read_text(encoding="utf-8"))
        self.meta = j["meta"]
        self.mean, self.scale = np.asarray(j["mean"], float), np.asarray(j["scale"], float)
        self.coef, self.intercept = np.atleast_2d(np.asarray(j["coef"], float)), np.atleast_1d(np.asarray(j["intercept"], float))
        self.features = list(self.meta["features"])
        self.classes = int(self.meta["classes"])
        self.class_index = np.asarray(self.meta["class_index"], int)
        self.window_s = int(self.meta.get("window_s", 300))
        self.file = Path(path).name
        # the rating (1..7) each class stands for: the file's own centres (5-class: 1-2, 3, 4, 5, 6-7), else class k = k + 1
        self.centers = np.asarray(self.meta.get("class_rating_centers") or np.arange(1, self.classes + 1), float)

    def predict_proba(self, X) -> np.ndarray:
        Z = (np.nan_to_num(np.asarray(X, float)) - self.mean) / self.scale
        s = Z @ self.coef.T + self.intercept
        if self.coef.shape[0] == 1:
            p1 = 1 / (1 + np.exp(-s[:, 0]))
            P = np.c_[1 - p1, p1]
        else:
            s = s - s.max(1, keepdims=True)
            P = np.exp(s)
            P /= P.sum(1, keepdims=True)
        out = np.zeros((len(Z), self.classes))
        out[:, self.class_index] = P
        return out


def load_models(d: Path | None = None) -> dict[str, LRModel]:
    d = Path(d or C.EMOTION_MODELS_DIR)
    out = {}
    for k, names in C.EMOTION_MODELS.items():
        found = next((d / n for n in ([names] if isinstance(names, str) else names) if (d / n).exists()), None)
        if found:
            out[k] = LRModel(found)
    return out


def read_ppg(d: Path) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """channel -> (unix seconds, raw counts), from a Biosignal Live recording's ppg.csv."""
    c = W._table(W._files(d, "ppg"))
    if "t" not in c:
        return {}
    t = c["t"] / 1000.0
    return {k: (t, c[k]) for k in ("ppg", "ppg_b", "ppg_c") if k in c and np.isfinite(c[k]).mean() > 0.9}


def beats(t: np.ndarray, x: np.ndarray, fs: float = 25.0) -> np.ndarray:
    """Beat times (unix s) from one PPG channel: resampled to an even fs grid, each stretch between gaps (> 2 s) on its own."""
    order = np.argsort(t)
    t, x = t[order], x[order]
    ok = np.isfinite(x)
    t, x = t[ok], x[ok]
    out = []
    cuts = np.r_[0, np.nonzero(np.diff(t) > 2.0)[0] + 1, len(t)]
    for a, b in zip(cuts[:-1], cuts[1:]):
        if t[b - 1] - t[a] < 30:
            continue
        g = np.arange(t[a], t[b - 1], 1 / fs)
        out.append(H.ppg_beats(g, np.interp(g, t[a:b], x[a:b]), fs, invert=True))
    return np.concatenate(out) if out else np.array([])


def intervals(bt: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """(time each interval ends, interval ms), without the ones spanning a gap."""
    if len(bt) < 2:
        return np.array([]), np.array([])
    iv = np.diff(bt) * 1000
    ok = iv < 2500
    return bt[1:][ok], iv[ok]


def quality(iv_ms: np.ndarray) -> float:
    """Successive-difference spread of the intervals relative to their median: lower is cleaner (fewer missed or extra beats)."""
    iv = iv_ms[(iv_ms > 250) & (iv_ms < 2500)]
    return float(np.std(np.diff(iv)) / np.median(iv)) if len(iv) > 20 else np.inf


def best_channel(ppg: dict, hr: tuple[np.ndarray, np.ndarray] | None) -> tuple[str | None, np.ndarray]:
    """The channel whose beats agree with the watch's own heart rate (within 6 bpm) and are cleanest."""
    ref = float(np.median(hr[1])) if hr is not None and len(hr[1]) else None
    best, best_q, best_bt = None, np.inf, np.array([])
    for ch, (t, x) in ppg.items():
        bt = beats(t, x)
        _, iv = intervals(bt)
        if len(iv) < 20:
            continue
        rate = 60000 / np.median(iv[(iv > 250) & (iv < 2500)])
        q = quality(iv)
        if ref is not None and abs(rate - ref) > 6:
            continue
        if q < best_q:
            best, best_q, best_bt = ch, q, bt
    return best, best_bt


def estimate(dirs: list[Path], t0: float, t1: float, models: dict[str, LRModel] | None = None) -> dict | None:
    """The day's per-minute estimate between t0 and t1 (unix s), or None without models or PPG.

    {"samples": [[t, arousal 1-5, valence 1-5]], "minutes", "calibration", "ppg_channels", "model", "accuracy", "note"}
    Valence is kept for completeness; it is at chance and is not shown as the body's valence anywhere."""
    models = models if models is not None else load_models()
    if not models:
        return None
    hr_all = W.load_many(dirs).get("hr")
    beat_t, chans = [], []
    for d in dirs:
        ppg = read_ppg(Path(d))
        if not ppg:
            continue
        hr = W.load(Path(d)).get("hr")
        ch, bt = best_channel(ppg, hr)
        if ch is None:
            continue
        if hr is not None and len(hr[0]):  # only beats while the watch read a heart rate (worn, in contact)
            near = np.abs(hr[0][np.clip(np.searchsorted(hr[0], bt), 0, len(hr[0]) - 1)] - bt) < 10
            bt = bt[near]
        beat_t.append(bt)
        chans.append({"recording": Path(d).name, "channel": ch})
    if not beat_t:
        return None
    bt = np.sort(np.concatenate(beat_t))
    iv_t, iv_ms = intervals(bt)
    window = max(m.window_s for m in models.values())
    first = max(t0, float(bt[0])) + window
    ends = np.arange(np.ceil(first / C.EMOTION_STEP_S) * C.EMOTION_STEP_S, min(t1, float(bt[-1])) + 1, C.EMOTION_STEP_S)
    if not len(ends):
        return None
    hr_t, hr_v = (hr_all[0].astype(float), hr_all[1].astype(float)) if hr_all is not None else (None, None)
    rows = H.window_rows(iv_t, iv_ms, ends, window, hr_t, hr_v)
    usable = np.isfinite(rows).all(1)
    if usable.sum() < C.EMOTION_MIN_CALIBRATION_MIN:
        return {"samples": [], "minutes": int(usable.sum()), "skipped": f"only {int(usable.sum())} usable minutes of beats "
                f"(at least {C.EMOTION_MIN_CALIBRATION_MIN} are needed to know this person's usual level)", "ppg_channels": chans}
    med = np.nanmedian(rows[usable], 0)
    iqr = np.nanpercentile(rows[usable], 75, 0) - np.nanpercentile(rows[usable], 25, 0)
    iqr[~(iqr > 0)] = 1.0
    norm = (rows - med) / iqr
    col = {k: i for i, k in enumerate(H.FEATURES)}
    exp = {}
    for k, m in models.items():
        P = m.predict_proba(norm[:, [col[f] for f in m.features]])
        exp[k] = P @ m.centers  # expected rating on the 1..7 scale
    samples, z = [], []
    za = [col[f] for f in models["arousal"].features] if "arousal" in models else []
    for i, e in enumerate(ends):
        if not usable[i]:
            continue
        five = {k: round(float(1 + (exp[k][i] - 1) * 4 / 6), 2) for k in exp}
        samples.append([int(e), five.get("arousal"), five.get("valence")])
        z.append(norm[i, za].tolist())
    any_m = next(iter(models.values()))
    return {"samples": samples, "minutes": len(samples), "scale": "1-5, like the ratings (the model's expected 1-7 rating, mapped onto 1-5)",
            "window_s": window, "step_s": C.EMOTION_STEP_S,
            "calibration": f"this day's {int(usable.sum())} usable minutes (median and IQR per feature, no ratings used)",
            "ppg_channels": chans, "model": {k: {"file": m.file, "features": m.features, "classes": m.classes}
                                             for k, m in models.items()} | {"kind": any_m.meta.get("kind")},
            "accuracy": C.EMOTION_ACCURACY, "note": C.EMOTION_NOTE,
            "_z": z}  # the arousal model's normalised features per sample, for pilot/personal.py; never exported


def at(est: dict | None, s: float, t: float) -> dict | None:
    """The estimate over [s, t): mean and peak arousal, minutes. Minutes stamp the end of their window."""
    if not est or not est.get("samples"):
        return None
    xs = [(u, a) for u, a, _ in est["samples"] if s < u <= t + 60 and a is not None]
    if not xs:
        return None
    a = [v for _, v in xs]
    k = int(np.argmax(a))
    return {"arousal_mean": round(float(np.mean(a)), 2), "arousal_peak": round(float(a[k]), 2), "peak_t": int(xs[k][0]), "minutes": len(xs)}
