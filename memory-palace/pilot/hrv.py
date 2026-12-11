"""HR and HRV features from the Galaxy Watch's PPG, as the emotion models were trained on them.

Copied from biosignal-live/model/hrvfeat.py (EmoWatch preprocessing: NeuroKit2 Kubios cleaning, then the 20%
successive-difference filter; time, frequency and Poincare HRV on a trailing window stepped every minute), with the
window passed in instead of read from an environment variable. Keep the two in step if the model code changes.
"""

from __future__ import annotations

import warnings

import numpy as np

FEATURES = [
    "HR",
    "MeanNN", "SDNN", "RMSSD", "SDSD", "CVNN", "CVSD", "MedianNN", "MadNN", "MCVNN", "IQRNN",
    "pNN50", "pNN20", "MinNN", "MaxNN",
    "LF", "HF", "VHF", "TP", "LFHF", "LFn", "HFn", "LnHF",
    "SD1", "SD2", "SD1SD2",
]
HRV_FEATURES = FEATURES[1:]


def _nk():
    import neurokit2 as nk  # slow to import; only the body step needs it
    if not hasattr(np, "trapz"):  # NeuroKit2 0.2.x still calls np.trapz, removed in NumPy 2.x
        np.trapz = np.trapezoid
    return nk


def limits(window_s: int) -> tuple[float, int]:
    """Beat coverage (s) and beats a window needs, else its features are NaN."""
    cover = min(120, 0.75 * window_s)
    return cover, int(min(60, 0.67 * cover))


def clean_intervals(ibi_ms):
    nk = _nk()
    ibi = np.asarray(ibi_ms, float)
    t = np.cumsum(ibi) / 1000.0
    peaks = nk.intervals_to_peaks(ibi, intervals_time=t, sampling_rate=1000)
    _, fixed = nk.signal_fixpeaks(peaks, sampling_rate=1000, method="kubios", iterative=True, show=False)
    rri = np.diff(fixed).astype(float)
    rt = np.cumsum(rri) / 1000.0
    keep = np.abs(np.diff(rri)) <= rri[:-1] * 0.2
    return rri[1:][keep], rt[1:][keep]


def hrv_features(ibi_ms, window_s: int = 300) -> dict:
    out = dict.fromkeys(HRV_FEATURES, np.nan)
    ibi = np.asarray(ibi_ms, float)
    ibi = ibi[np.isfinite(ibi) & (ibi > 250) & (ibi < 2500)]
    cover, beats = limits(window_s)
    if len(ibi) < beats or ibi.sum() / 1000 < cover:
        return out
    nk = _nk()
    from neurokit2.hrv.hrv_nonlinear import _hrv_nonlinear_poincare as poincare
    from neurokit2.hrv.hrv_utils import _hrv_format_input
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        try:
            rri, rt = clean_intervals(ibi)
            if len(rri) < beats:
                return out
            d = {"RRI": rri, "RRI_Time": rt}
            merged = {}
            merged.update(nk.hrv_time(d, sampling_rate=1000, show=False).iloc[0].to_dict())
            merged.update(nk.hrv_frequency(d, sampling_rate=1000, interpolation_rate=4, normalize=False, show=False).iloc[0].to_dict())
            rri_f, rt_f, missing = _hrv_format_input(d, sampling_rate=1000)
            merged.update({"HRV_" + k: v for k, v in poincare(rri_f, rri_time=rt_f, rri_missing=missing, out={}).items()})
            for k in HRV_FEATURES:
                v = merged.get("HRV_" + k, np.nan)
                out[k] = float(v) if v is not None and np.isfinite(v) else np.nan
        except Exception:  # noqa: BLE001  (an unusable window is NaN, as in training)
            pass
    return out


def ppg_beats(t_s, x, fs: float = 25.0, invert: bool = True) -> np.ndarray:
    """Beat times (s) from PPG on a uniform grid. invert=True for raw optical counts (the Galaxy Watch's ppg channels),
    where a beat is a dip."""
    from scipy import interpolate, signal
    t_s = np.asarray(t_s, float)
    sos = signal.butter(3, [0.6, 4.0], btype="band", fs=fs, output="sos")
    f = signal.sosfiltfilt(sos, np.asarray(x, float))
    if invert:
        f = -f
    d1 = np.gradient(f)
    pk, _ = signal.find_peaks(d1, distance=int(fs * 0.33), prominence=np.percentile(d1, 90) * 0.3)
    pk = _refractory(pk, d1, fs)
    out = []
    for p in pk:
        if 3 <= p < len(f) - 3:
            seg = np.arange(p - 3, p + 4)
            sp = interpolate.CubicSpline(t_s[seg], d1[seg])
            tt = np.linspace(t_s[p - 1], t_s[p + 1], 41)
            out.append(tt[np.argmax(sp(tt))])
    return np.asarray(out)


def _refractory(pk, d1, fs, frac=0.6, n_ctx=10):
    pk = np.asarray(pk)
    if len(pk) < 4:
        return pk
    h = d1[pk]
    strong = pk[h >= np.median(h)]
    if len(strong) < 3:
        return pk
    ss = np.diff(strong)
    keep = []
    for p in pk:
        j = np.searchsorted(strong, p)
        loc = np.median(ss[max(0, j - n_ctx):j + n_ctx]) if len(ss) else fs
        if keep and p - keep[-1] < frac * loc:
            if d1[p] > d1[keep[-1]]:
                keep[-1] = p
            continue
        keep.append(p)
    return np.asarray(keep)


def window_rows(iv_t, iv_ms, end_times, window_s: int = 300, hr_t=None, hr_bpm=None) -> np.ndarray:
    """One row of FEATURES per window end (s): HRV over the trailing window_s, HR the mean bpm over the last 60 s."""
    mid, ibi = np.asarray(iv_t, float), np.asarray(iv_ms, float)
    rows = []
    for e in end_times:
        m = (mid > e - window_s) & (mid <= e)
        r = hrv_features(ibi[m], window_s)
        if hr_t is not None:
            hm = (hr_t > e - 60) & (hr_t <= e)
            r["HR"] = float(np.nanmean(hr_bpm[hm])) if hm.any() else np.nan
        else:
            mm = (mid > e - 60) & (mid <= e) & (ibi > 250) & (ibi < 2500)
            r["HR"] = 60000.0 / np.median(ibi[mm]) if mm.sum() >= 20 else np.nan
        rows.append([r[k] for k in FEATURES])
    return np.asarray(rows, float).reshape(len(rows), len(FEATURES))
