"""Step 5: physiology features for every ESM window and DRM event window.

coverage_hr / coverage_gsr = valid seconds / window seconds (1 Hz). Below config.COVERAGE_MIN the
features of that signal are left empty (NaN): nothing is imputed.

HR:     mean, sd, max, and change vs that participant-day's median of valid HR.
GSR:    mean, sd, max, slope (uS/min, least squares), scr_count (see scr_count()).
Motion: the column is RMS acceleration including gravity, so movement = |motion - 9.81|.
        motion_mean/max are raw; motion_dyn_mean/max are the gravity-removed values, and
        exertion = motion_dyn_mean >= EXERTION_MOTION_DYN (physical activity confounds HR).
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from . import config as C

FEATURES = [
    "coverage_hr", "coverage_gsr", "coverage_motion",
    "hr_mean", "hr_sd", "hr_max", "hr_day_median", "hr_delta_vs_day_median",
    "gsr_mean", "gsr_sd", "gsr_max", "gsr_slope_per_min", "scr_count",
    "motion_mean", "motion_max", "motion_dyn_mean", "motion_dyn_max", "exertion",
]


def scr_count(x: np.ndarray) -> int:
    """Count skin-conductance responses in a 1 Hz series (NaN = invalid sample).

    A response is a run of strictly rising samples whose rise within its first SCR_MAX_RISE_S
    seconds is >= SCR_MIN_RISE_US; responses starting < SCR_REFRACTORY_S after the previous
    response's peak are merged. Runs are broken by invalid samples.
    """
    if len(x) < 2:
        return 0
    d = np.diff(x)
    pos = np.nan_to_num(d, nan=0.0) > 0
    if not pos.any():
        return 0
    edges = np.diff(np.concatenate([[0], pos.astype(np.int8), [0]]))
    starts, ends = np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)  # run = d[s:e] -> x[s..e]
    n, last_peak = 0, -10**9
    for s, e in zip(starts, ends):
        top = min(s + C.SCR_MAX_RISE_S, e)
        if x[top] - x[s] >= C.SCR_MIN_RISE_US and s - last_peak >= C.SCR_REFRACTORY_S:
            n += 1
            last_peak = e
    return n


def _slope_per_min(t_s: np.ndarray, y: np.ndarray) -> float:
    if len(y) < 3:
        return np.nan
    tm = (t_s - t_s[0]) / 60.0
    return float(np.polyfit(tm, y, 1)[0])


class ParticipantPhysio:
    """One participant's 1 Hz series with fast window slicing."""

    def __init__(self, df: pd.DataFrame) -> None:
        self.df = df
        self.t = df.time.values.astype("datetime64[s]").astype(np.int64)
        valid_hr = df[df.hr_valid]
        self.day_median = valid_hr.groupby("date").hr.median().to_dict()

    @classmethod
    def load(cls, pid: str) -> "ParticipantPhysio | None":
        path = C.INTERIM / "physio" / f"{pid}.parquet"
        return cls(pd.read_parquet(path)) if path.exists() else None

    def window(self, start: pd.Timestamp, end: pd.Timestamp, date: str) -> dict:
        out: dict = {k: np.nan for k in FEATURES}
        out["exertion"] = None
        secs = (end - start).total_seconds()
        if secs <= 0:
            return out
        a = np.int64(start.value // 10**9)
        b = np.int64(end.value // 10**9)
        i, j = np.searchsorted(self.t, a, "left"), np.searchsorted(self.t, b, "left")
        w = self.df.iloc[i:j]
        out["coverage_motion"] = min(1.0, len(w) / secs)
        out["coverage_hr"] = min(1.0, float(w.hr_valid.sum()) / secs)
        out["coverage_gsr"] = min(1.0, float(w.gsr_valid.sum()) / secs)
        med = self.day_median.get(date, np.nan)
        out["hr_day_median"] = med
        if out["coverage_hr"] >= C.COVERAGE_MIN:
            hr = w.hr[w.hr_valid].to_numpy()
            out.update(hr_mean=hr.mean(), hr_sd=hr.std(ddof=1) if len(hr) > 1 else np.nan, hr_max=hr.max(),
                       hr_delta_vs_day_median=hr.mean() - med if not np.isnan(med) else np.nan)
        if out["coverage_gsr"] >= C.COVERAGE_MIN:
            g = w.gsr.where(w.gsr_valid).to_numpy(dtype=float)
            gv = g[~np.isnan(g)]
            tv = self.t[i:j][~np.isnan(g)]
            out.update(gsr_mean=gv.mean(), gsr_sd=gv.std(ddof=1) if len(gv) > 1 else np.nan, gsr_max=gv.max(),
                       gsr_slope_per_min=_slope_per_min(tv.astype(float), gv), scr_count=scr_count(g))
        if out["coverage_motion"] >= C.COVERAGE_MIN:
            out.update(motion_mean=w.motion.mean(), motion_max=w.motion.max(),
                       motion_dyn_mean=w.motion_dyn.mean(), motion_dyn_max=w.motion_dyn.max())
            out["exertion"] = bool(out["motion_dyn_mean"] >= C.EXERTION_MOTION_DYN)
        return out


def compute(windows: pd.DataFrame) -> pd.DataFrame:
    """windows: columns [key, participant_id, start, end, date] -> key + FEATURES."""
    rows = []
    for pid, grp in windows.groupby("participant_id", sort=True):
        phys = ParticipantPhysio.load(pid)
        for r in grp.itertuples(index=False):
            feats = phys.window(r.start, r.end, r.date) if phys is not None else {k: np.nan for k in FEATURES}
            if phys is None:
                feats["exertion"] = None
            rows.append({"key": r.key, "has_physio": phys is not None, **feats})
    return pd.DataFrame(rows)


def run(esm: pd.DataFrame, drm: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    ew = pd.DataFrame({"key": esm.esm_id, "participant_id": esm.participant_id,
                       "start": esm.window_start, "end": esm.window_end, "date": esm.date})
    dw = pd.DataFrame({"key": drm.event_id, "participant_id": drm.participant_id,
                       "start": drm.start_dt, "end": drm.end_dt, "date": drm.night_date})
    ef = compute(ew).rename(columns={"key": "esm_id"})
    df = compute(dw).rename(columns={"key": "event_id"})
    ef.to_parquet(C.INTERIM / "esm_physio.parquet", index=False)
    df.to_parquet(C.INTERIM / "drm_physio.parquet", index=False)
    return ef, df
