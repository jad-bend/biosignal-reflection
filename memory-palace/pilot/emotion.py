"""Arousal (and valence) per minute from the body, with the 7-class emotion models trained in biosignal-live/model
(logistic regression on HR and HRV over a trailing 5-minute window; EmoWatch + K-EmoPhone, tested on WESAD).

    PPG (Biosignal Live's ppg.csv, 25 Hz raw optical counts) -> beats (pilot/hrv.py) -> one feature row per minute
    -> each feature normalised for this person: (x - median) / IQR over all of the day's minutes (no labels used)
    -> the model's 7 class probabilities -> expected rating on its -3..+3 scale -> the app's 1-5

The weights are not in git (EmoWatch is unpublished): copy biosignal-live/model/models/{arousal,valence}_7class.lr.json
to config.EMOTION_MODELS_DIR. Without them the step is skipped and nothing else changes.

How far to trust it is in config.EMOTION_ACCURACY and goes with every estimate: arousal is a little better than chance
across people, valence is at chance.

Personal models (tools/personalize_emotion.py): when config.EMOTION_PERSONAL_DIR/<PID>/ holds {arousal,valence}_7class.lr.json,
that participant's films use them, one film at a time. Their meta.norm_mode says how to normalise: 'day' (as above, over
the film's recording) or 'baseline' (centred on the film's resting baseline before it, scaled by the recording's IQR).
Their meta.personal.test is how well they did on that person's held-out ratings, which then goes with the estimate.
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


def load_personal(pid: str, d: Path | None = None) -> dict[str, LRModel]:
    """This participant's own models (both targets, or none: a half pair would mix personal and general): the more
    recently fitted of the data folder's copy (the bucket, when hosted) and the one committed in the repo, so a refit
    that is committed is used even where an older copy sits in the data folder; the data folder's on a tie."""
    found = []
    for base in [Path(d)] if d else [C.EMOTION_PERSONAL_DIR, C.EMOTION_PERSONAL_REPO_DIR]:
        paths = {k: base / str(pid).upper() / n for k, n in C.EMOTION_PERSONAL_MODELS.items()}
        if all(p.exists() for p in paths.values()):
            found.append(paths)
    if not found:
        return {}

    def fitted(paths: dict) -> str:
        try:
            return min(str(json.loads(p.read_text(encoding="utf-8"))["meta"]["personal"].get("created") or "") for p in paths.values())
        except (OSError, ValueError, KeyError, TypeError):
            return ""
    best = max(found, key=fitted)  # max keeps the first (the data folder's) on a tie
    return {k: LRModel(p) for k, p in best.items()}


def baseline_rows(ends: np.ndarray, window: int, baseline: tuple[float, float] | None, slack: float = 30.0) -> np.ndarray:
    """Rows whose window lies inside the resting baseline [from, to] (unix s), give or take `slack` for the minute grid."""
    if not baseline:
        return np.zeros(len(ends), bool)
    b0, b1 = baseline
    return (ends <= b1 + slack) & (ends - window >= b0 - slack)


def normalise(rows: np.ndarray, usable: np.ndarray, base_rows: np.ndarray | None = None) -> np.ndarray:
    """(x - median) / IQR per feature over the usable rows; centred on the median of base_rows instead when given
    (usable baseline rows, which may include one that is not output)."""
    med = np.nanmedian(rows[usable], 0)
    iqr = np.nanpercentile(rows[usable], 75, 0) - np.nanpercentile(rows[usable], 25, 0)
    iqr[~(iqr > 0)] = 1.0
    if base_rows is not None and base_rows.any():
        med = np.nanmedian(rows[base_rows], 0)
    return (rows - med) / iqr


def read_ppg(d: Path) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """channel -> (unix seconds, raw counts), from a Biosignal Live recording's ppg.csv."""
    c = W._table(W._files(d, "ppg"))
    if "t" not in c:
        return {}
    t = c["t"] / 1000.0
    return {k: (t, c[k]) for k in ("ppg", "ppg_b", "ppg_c") if k in c and np.isfinite(c[k]).mean() > 0.9}


def beats(t: np.ndarray, x: np.ndarray, fs: float = 25.0, chunk_s: float = 120.0, pad_s: float = 10.0) -> np.ndarray:
    """Beat times (unix s) from one PPG channel: resampled to an even fs grid, each stretch between gaps (> 2 s) on its own,
    detected in chunk_s pieces (with pad_s either side). The detector's threshold follows the signal's size, so over a whole
    recording one stretch of movement hid the beats of quieter minutes (about 30% of film minutes lost)."""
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
        xi = np.interp(g, t[a:b], x[a:b])
        for s0 in np.arange(g[0], g[-1], chunk_s):
            m = (g >= s0 - pad_s) & (g < s0 + chunk_s + pad_s)
            if m.sum() < fs * 20:
                continue
            bt = H.ppg_beats(g[m], xi[m], fs, invert=True)
            out.append(bt[(bt >= s0) & (bt < s0 + chunk_s)])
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


def estimate(dirs: list[Path], t0: float, t1: float, models: dict[str, LRModel] | None = None,
             baseline: tuple[float, float] | None = None) -> dict | None:
    """The per-minute estimate between t0 and t1 (unix s) from these recordings, or None without models or PPG.

    {"samples": [[t, arousal 1-5, valence 1-5]], "minutes", "calibration", "ppg_channels", "model", "accuracy", "note"}
    baseline: the resting baseline (unix s) for models whose meta.norm_mode is 'baseline'."""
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
    # one more row ending exactly when the resting baseline ends, so a rest as long as the window is covered whole
    # (the minute grid's first full window can end after it); used to centre the features only, never output
    extra = np.zeros(len(ends), bool)
    if baseline and baseline[1] - window >= float(bt[0]) - 30 and not (np.abs(ends - baseline[1]) < 1).any():
        ends = np.r_[ends, baseline[1]]
        extra = np.r_[extra, True]
        order = np.argsort(ends, kind="stable")
        ends, extra = ends[order], extra[order]
    hr_t, hr_v = (hr_all[0].astype(float), hr_all[1].astype(float)) if hr_all is not None else (None, None)
    rows = H.window_rows(iv_t, iv_ms, ends, window, hr_t, hr_v)
    col = {k: i for i, k in enumerate(H.FEATURES)}
    used = sorted({col[f] for m in models.values() for f in m.features})
    usable = np.isfinite(rows[:, used]).all(1)  # the models' own features (the spectral ones are often missing and unused)
    out_rows = usable & ~extra
    if out_rows.sum() < C.EMOTION_MIN_CALIBRATION_MIN:
        return {"samples": [], "minutes": int(out_rows.sum()), "skipped": f"only {int(out_rows.sum())} usable minutes of beats "
                f"(at least {C.EMOTION_MIN_CALIBRATION_MIN} are needed to know this person's usual level)", "ppg_channels": chans}
    norm = normalise(rows, out_rows)
    base = baseline_rows(ends, window, baseline)
    n_base = int((base & usable).sum())
    norm_base = normalise(rows, out_rows, base & usable) if n_base else None
    exp, how = {}, {}
    for k, m in models.items():
        want = m.meta.get("norm_mode", "day")
        X = norm_base if want == "baseline" and norm_base is not None else norm
        how[k] = "baseline" if X is norm_base else "day" + (" (no usable baseline minutes)" if want == "baseline" else "")
        P = m.predict_proba(X[:, [col[f] for f in m.features]])
        exp[k] = P @ m.centers  # expected rating on the 1..7 scale
    samples, z = [], []
    za = [col[f] for f in models["arousal"].features] if "arousal" in models else []
    for i, e in enumerate(ends):
        if not out_rows[i]:
            continue
        five = {k: round(float(1 + (exp[k][i] - 1) * 4 / 6), 2) for k in exp}
        samples.append([int(e), five.get("arousal"), five.get("valence")])
        z.append(norm[i, za].tolist())
    any_m = next(iter(models.values()))
    return {"samples": samples, "minutes": len(samples), "scale": "1-5, like the ratings (the model's expected 1-7 rating, mapped onto 1-5)",
            "window_s": window, "step_s": C.EMOTION_STEP_S,
            "calibration": f"{int(out_rows.sum())} usable minutes (median and IQR per feature, no ratings used)"
                           + (f"; centred on {n_base} resting-baseline minute(s) for " + ", ".join(k for k, h in how.items() if h == "baseline")
                              if any(h == "baseline" for h in how.values()) else ""),
            "normalised": how,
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
