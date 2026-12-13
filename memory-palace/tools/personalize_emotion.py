"""Personal emotion models: the base 7-class (5-min HRV window) and 5-class (1-min window) logistic regressions,
adjusted to one person with their own film ratings and the resting baseline before each film.

    python tools/personalize_emotion.py VIEWING.zip [...] --shift HYUNG:the-deadly-companion:arousal:-2

Per person:
  1. Features: beats from the cleanest PPG channel of each viewing (pilot/emotion.py), one row per minute on a grid
     anchored at the baseline's start (pilot/hrv.py), at each model's window. A rating gets the last row ending at or
     before it. Ratings within 30 s of each other (a mark and the scheduled question) count once (the later one).
  2. Normalisation, label-free: 'day' = as deployed (median and IQR of the viewing's minutes); 'baseline' = centred on
     the resting baseline's minutes, scaled by the viewing's IQR.
  3. Personal offset: each class's bias moves by log(their class frequency, smoothed) - log(mean predicted probability)
     on the fitting labels, so the model sits at their own rating level.
  4. Within-person fine-tune: the weights are refitted on their labels with a pull back to the base weights,
     lambda * ||W - W_offset||^2, lambda chosen by leave-one-out on the fitting labels (infinite = offset only).

Evaluation: half of each person's labels at random for fitting (with the baselines), half for testing; one seeded split
is reported, plus the spread over many random splits (both stratified: each film's high and low ratings split evenly), plus a stricter check that fits on one film and tests on the
other (neighbouring ratings share heart data when split at random). Final models: per person and model, the variant with the best mean of macro and high-vs-low AUROC over the random
splits, refitted on every label (meta.norm_mode: 'day' or 'baseline'; pilot/emotion.py loads them by participant id).

The base weights are trained in part on EmoWatch (unpublished). The personal models go to data/models/emotion/personal/;
only each participant's 7-class arousal and valence files are committed (the researchers' decision, 2026-12-12), and the
5-class files and results.json stay local.
"""

from __future__ import annotations

import argparse
import csv
import io
import os
import json
import pickle
import re
import sys
import time
import zipfile
from pathlib import Path

import numpy as np
from scipy.optimize import minimize

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from pilot import config as C  # noqa: E402
from pilot import emotion as E  # noqa: E402
from pilot import hrv as H  # noqa: E402

# the 1-minute 5-class weights are kept outside the repo (EMOTION_1MIN_DIR)
ONE_MIN = Path(os.environ.get("EMOTION_1MIN_DIR") or Path.home() / "Desktop" / "emotion-models-1min")
BASES = {
    "7class": {"arousal": C.EMOTION_MODELS_DIR / "arousal_7class.lr.json", "valence": C.EMOTION_MODELS_DIR / "valence_7class.lr.json"},
    "5class_w60": {"arousal": ONE_MIN / "arousal_5class_w60.lr.json", "valence": ONE_MIN / "valence_5class_w60.lr.json"},
}
GROUP5 = {1: 0, 2: 0, 3: 1, 4: 2, 5: 3, 6: 4, 7: 4}
LAMBDAS = [0.03, 0.3, 3.0, 30.0, np.inf]
HIGH = 5  # "high" = a rating of 5 or more (4 is the commonest rating here, the scale's neutral)
MERGE_S = 30
MODEL_FEATURES = ["HR", "MeanNN", "MedianNN", "RMSSD", "SDSD", "pNN50", "pNN20", "SD1"]
OUT = C.DATA / "models" / "emotion" / "personal"


# ---------------- reading a viewing export ----------------

def _csv(z: zipfile.ZipFile, name: str) -> list[dict]:
    return list(csv.DictReader(io.StringIO(z.read(name).decode("utf-8", "replace"))))


def _num(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


FILM_ALIASES = {"the-deadly-companions": "the-deadly-companion"}


def film_key(name: str) -> str:
    """One name per film across exports ("charade-final" and "charade" are the same film)."""
    name = re.sub(r"-final$", "", name.lower())
    return FILM_ALIASES.get(name, name)


def load_viewing(path: Path, shifts: list[tuple[str, str, str, int]]) -> dict:
    z = zipfile.ZipFile(path)
    names = z.namelist()
    log = json.loads(z.read(next(n for n in names if n.endswith("watcher_log.json"))))
    m = re.match(r"([A-Za-z0-9]+)_(.+?)_(\d{12})", Path(path).stem)
    pid, film = m.group(1).upper(), film_key(m.group(2))
    ppg_t, ppg = [], {"ppg": [], "ppg_b": [], "ppg_c": []}
    hr_t, hr_v = [], []
    for n in sorted(x for x in names if x.endswith("/ppg.csv") and "biosignal-live/" in x):
        for r in _csv(z, n):
            t = _num(r.get("t"))
            if t is None:
                continue
            ppg_t.append(t / 1000)
            for k in ppg:
                ppg[k].append(_num(r.get(k)) if r.get(k) not in (None, "") else np.nan)
    for n in sorted(x for x in names if x.endswith("/hr.csv") and "biosignal-live/" in x):
        for r in _csv(z, n):
            t, b = _num(r.get("t")), _num(r.get("bpm"))
            if t is not None and b is not None and b > 30:
                hr_t.append(t / 1000)
                hr_v.append(b)
    t = np.asarray(ppg_t)
    ppg_d = {k: (t, np.asarray(v, float)) for k, v in ppg.items() if len(v) and np.isfinite(np.asarray(v, float)).mean() > 0.9}
    ratings = []
    for r in _csv(z, next(n for n in names if n.endswith("aligned/self_report.csv"))):
        v, a, w = _num(r.get("valence")), _num(r.get("arousal")), _num(r.get("wall_ms"))
        if v is None or a is None or w is None:
            continue
        lab = {"t": w / 1000, "valence": v, "arousal": a, "source": r.get("source")}
        for sp, sf, target, delta in shifts:
            if sp == pid and sf == film:
                lab[target] = float(np.clip(lab[target] + delta, 1, 7))
        ratings.append(lab)
    ratings.sort(key=lambda x: x["t"])
    merged = []
    for lab in ratings:  # a mark and the scheduled question answered together are one rating (keep the later)
        if merged and lab["t"] - merged[-1]["t"] <= MERGE_S:
            merged[-1] = lab
        else:
            merged.append(lab)
    b = log.get("baseline") or {}
    return {"pid": pid, "film": film, "file": Path(path).name, "ppg": ppg_d, "hr": (np.asarray(hr_t), np.asarray(hr_v)),
            "baseline": (b["from"] / 1000, b["to"] / 1000) if b.get("from") else None, "ratings": merged, "ratings_raw": len(ratings)}


def features(v: dict, window: int) -> dict:
    """Rows of H.FEATURES per minute (grid from the baseline's start), which are baseline, and each rating's row."""
    ch, bt = E.best_channel(v["ppg"], v["hr"])
    if ch is None:
        raise RuntimeError(f"{v['file']}: no PPG channel agrees with the watch's heart rate")
    ht, hv = v["hr"]
    near = np.abs(ht[np.clip(np.searchsorted(ht, bt), 0, len(ht) - 1)] - bt) < 10
    bt = bt[near]
    iv_t, iv_ms = E.intervals(bt)
    start = v["baseline"][0] if v["baseline"] else float(bt[0])
    ends = np.arange(start + window, float(bt[-1]) + 1, 60.0)
    rows = H.window_rows(iv_t, iv_ms, ends, window, ht.astype(float), hv.astype(float))
    usable = np.isfinite(rows[:, [H.FEATURES.index(k) for k in MODEL_FEATURES]]).all(1)
    # the grid starts at the baseline's start, so a row is a baseline row when its window ends inside the baseline
    is_base = ends <= v["baseline"][1] + 1 if v["baseline"] else np.zeros(len(ends), bool)
    lab_rows = []
    for lab in v["ratings"]:
        i = int(np.searchsorted(ends, lab["t"], "right") - 1)
        lab_rows.append(i if i >= 0 and usable[i] else -1)
    return {"ends": ends, "rows": rows, "usable": usable, "is_base": is_base & usable, "lab_rows": np.asarray(lab_rows), "channel": ch,
            "beats": int(len(bt))}


def normalise(f: dict, how: str) -> np.ndarray:
    ok = f["usable"]
    with np.errstate(all="ignore"):
        return _norm(f, ok, how)


def _norm(f, ok, how):
    med = np.nanmedian(f["rows"][ok], 0)
    iqr = np.nanpercentile(f["rows"][ok], 75, 0) - np.nanpercentile(f["rows"][ok], 25, 0)
    iqr[~(iqr > 0)] = 1.0
    if how == "baseline" and f["is_base"].any():
        med = np.nanmedian(f["rows"][f["is_base"]], 0)
    return (f["rows"] - med) / iqr


# ---------------- the model and its personal adjustments ----------------

class Base:
    def __init__(self, path: Path):
        self.m = E.LRModel(path)
        self.j = json.loads(Path(path).read_text(encoding="utf-8"))
        self.col = [H.FEATURES.index(k) for k in self.m.features]
        self.K = self.m.classes

    def z(self, Xn: np.ndarray) -> np.ndarray:
        return (np.nan_to_num(Xn[:, self.col]) - self.m.mean) / self.m.scale

    def cls(self, rating: np.ndarray) -> np.ndarray:
        r = np.clip(np.rint(rating), 1, 7).astype(int)
        return r - 1 if self.K == 7 else np.vectorize(GROUP5.get)(r)


def softmax(S):
    S = S - S.max(1, keepdims=True)
    P = np.exp(S)
    return P / P.sum(1, keepdims=True)


def offset(W, b, Z, y, K):
    """Per-class bias so the mean predicted probabilities match their (smoothed) class frequencies."""
    P = softmax(Z @ W.T + b)
    freq = (np.bincount(y, minlength=K) + 0.5) / (len(y) + 0.5 * K)
    return b + np.log(freq) - np.log(P.mean(0) + 1e-9)


def finetune(W0, b0, Z, y, K, lam):
    if not np.isfinite(lam):
        return W0, b0
    Y = np.eye(K)[y]
    n, F = Z.shape
    lam_b = 0.01

    def f(p):
        W, b = p[:K * F].reshape(K, F), p[K * F:]
        P = softmax(Z @ W.T + b)
        loss = -np.mean(np.log(P[np.arange(n), y] + 1e-12)) + lam * np.sum((W - W0) ** 2) + lam_b * np.sum((b - b0) ** 2)
        G = (P - Y) / n
        gW = G.T @ Z + 2 * lam * (W - W0)
        gb = G.sum(0) + 2 * lam_b * (b - b0)
        return loss, np.r_[gW.ravel(), gb]

    r = minimize(f, np.r_[W0.ravel(), b0], jac=True, method="L-BFGS-B", options={"maxiter": 300})
    return r.x[:K * F].reshape(K, F), r.x[K * F:]


def fit(base: Base, Z, y, method: str, lam: float | None = None):
    """(W, b, lambda) for method 'base' | 'offset' | 'finetune' (lambda by leave-one-out if not given)."""
    W, b = base.m.coef.copy(), base.m.intercept.copy()
    if method == "base" or len(y) == 0:
        return W, b, None
    b = offset(W, b, Z, y, base.K)
    if method == "offset":
        return W, b, None
    if lam is None:
        lam = choose_lambda(base, Z, y)
    W2, b2 = finetune(W, b, Z, y, base.K, lam)
    return W2, b2, lam


def choose_lambda(base: Base, Z, y) -> float:
    n = len(y)
    if n < 6:
        return np.inf
    best, best_ll = np.inf, -np.inf
    for lam in LAMBDAS:
        ll = 0.0
        for i in range(n):
            tr = np.arange(n) != i
            W, b = base.m.coef.copy(), base.m.intercept.copy()
            b = offset(W, b, Z[tr], y[tr], base.K)
            W, b = finetune(W, b, Z[tr], y[tr], base.K, lam)
            ll += np.log(softmax(Z[i:i + 1] @ W.T + b)[0, y[i]] + 1e-12)
        if ll > best_ll + 1e-9:
            best, best_ll = lam, ll
    return best


# ---------------- scores ----------------

def auroc(score, pos) -> float:
    score, pos = np.asarray(score, float), np.asarray(pos, bool)
    n1, n0 = pos.sum(), (~pos).sum()
    if n1 == 0 or n0 == 0:
        return np.nan
    order = np.argsort(score, kind="mergesort")
    ranks = np.empty(len(score))
    s = score[order]
    i = 0
    while i < len(s):
        j = i
        while j + 1 < len(s) and s[j + 1] == s[i]:
            j += 1
        ranks[order[i:j + 1]] = (i + j) / 2 + 1
        i = j + 1
    return float((ranks[pos].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def scores(P, y, rating, centers, film) -> dict:
    """macro: one-vs-rest AUROC averaged over the classes present; high_low: the expected rating against rating >= HIGH;
    hl_film: high_low within each film, averaged over films that have both (so a film's overall level cannot help)."""
    per = [auroc(P[:, k], y == k) for k in range(P.shape[1])]
    per = [a for a in per if np.isfinite(a)]
    e = P @ centers
    within = [auroc(e[film == f], rating[film == f] >= HIGH) for f in np.unique(film)]
    within = [a for a in within if np.isfinite(a)]
    return {"macro": float(np.mean(per)) if per else np.nan, "high_low": auroc(e, rating >= HIGH),
            "hl_film": float(np.mean(within)) if within else np.nan, "n": int(len(y)), "n_high": int((rating >= HIGH).sum())}


# ---------------- per person ----------------

def person_data(views: list[dict], base: Base, norm: str) -> dict:
    Zs, rat, film = [], {"arousal": [], "valence": []}, []
    for v in views:
        f = v["_f"][base.m.window_s]
        Xn = normalise(f, norm)
        for lab, i in zip(v["ratings"], f["lab_rows"]):
            if i < 0:
                continue
            Zs.append(base.z(Xn[i:i + 1])[0])
            rat["arousal"].append(lab["arousal"])
            rat["valence"].append(lab["valence"])
            film.append(v["film"])
    return {"Z": np.asarray(Zs), "rating": {k: np.asarray(x) for k, x in rat.items()}, "film": np.asarray(film)}


def half_split(strata: np.ndarray, rng) -> np.ndarray:
    """Fitting mask: each stratum (film x high/low rating) is shuffled and split in half, so high and low ratings of each
    film fall evenly on both sides. A stratum with an odd count gives its spare rating to fitting and testing in turn."""
    tr = np.zeros(len(strata), bool)
    spare_to_fit = bool(rng.integers(2))
    for g in np.unique(strata):
        idx = rng.permutation(np.flatnonzero(strata == g))
        k = len(idx) // 2
        if len(idx) % 2:
            k += spare_to_fit
            spare_to_fit = not spare_to_fit
        tr[idx[:k]] = True
    return tr


METHODS = ["base_day", "base_baseline", "offset", "finetune"]


def evaluate(d_day, d_base, base: Base, target: str, tr: np.ndarray, te: np.ndarray, lam_cache: dict | None = None) -> dict:
    out = {}
    for meth in METHODS:
        d = d_day if meth == "base_day" else d_base
        Z, r = d["Z"], d["rating"][target]
        y = base.cls(r)
        kind = "base" if meth.startswith("base") else meth
        lam = None
        if kind == "finetune" and lam_cache is not None:
            key = tuple(np.flatnonzero(tr))
            lam = lam_cache.get(key)
        W, b, lam = fit(base, Z[tr], y[tr], kind, lam)
        if kind == "finetune" and lam_cache is not None:
            lam_cache[tuple(np.flatnonzero(tr))] = lam
        P = np.zeros((te.sum(), base.K))
        P[:, base.m.class_index] = softmax(Z[te] @ W.T + b)
        out[meth] = scores(P, y[te], r[te], base.m.centers, d["film"][te]) | ({"lambda": lam} if kind == "finetune" else {})
    return out


VARIANT = {"base_day": ("base", "day", "the general model as deployed (no personal adjustment)"),
           "base_baseline": ("base", "baseline", "the general model, features centred on the film's resting baseline"),
           "offset": ("offset", "baseline", "personal class offsets on the general model, baseline-centred"),
           "finetune": ("finetune", "baseline", "personal offsets and weights refitted towards the general model, baseline-centred")}
NORM_TEXT = {"day": "(x - median of the viewing's usable minutes) / IQR of the viewing's minutes; missing -> 0",
             "baseline": "(x - median of the viewing's resting-baseline minutes) / IQR of the viewing's minutes; missing -> 0"}


def best_variant(summ: dict) -> str:
    """The variant with the highest mean of macro and high-vs-low AUROC over the random splits (ties: the simpler one)."""
    def score(m):
        v = [summ[m][k]["mean"] for k in ("macro", "high_low")]
        return float(np.nanmean(v)) if np.isfinite(v).any() else -1.0
    return max(METHODS, key=lambda m: (round(score(m), 3), -METHODS.index(m)))


def save_final(base, path, pid, d_day, d_base, target, summ, films, model_key, report, a) -> None:
    """The chosen variant fitted on every label, as an LRModel file (meta.norm_mode says how to normalise its input)."""
    m = best_variant(summ)
    kind, norm, words = VARIANT[m]
    d = d_day if norm == "day" else d_base
    y_all = base.cls(d["rating"][target])
    W, b, lam = fit(base, d["Z"], y_all, kind)
    j = json.loads(json.dumps(base.j))
    j["coef"], j["intercept"] = W.tolist(), b.tolist()
    test = {k: round(summ[m][k]["mean"], 3) for k in ("macro", "high_low", "hl_film") if np.isfinite(summ[m][k]["mean"])}
    j["meta"] = {**{k: v for k, v in base.j["meta"].items() if k != "evaluation"}, "norm": NORM_TEXT[norm], "norm_mode": norm,
                 "personal": {"pid": pid, "base_file": Path(path).name, "variant": m, "method": words, "labels": int(len(y_all)),
                              "lambda": None if lam is None or not np.isfinite(lam) else lam, "films": films,
                              "test": test | {"splits": report["splits"], "high_is": f"rating >= {HIGH}",
                                              "how": "mean over random half splits stratified by film and high rating"},
                              "variants_tested": {k: {kk: round(summ[k][kk]["mean"], 3) for kk in ("macro", "high_low")} for k in METHODS},
                              "shifts": [s for s in a.shift if s.upper().startswith(pid + ":")], "created": report["created"]}}
    dest = a.out / pid / Path(path).name
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(j, indent=1), encoding="utf-8")
    report["final"].setdefault(pid, {})[f"{model_key}/{target}"] = {"file": str(dest), "variant": m, "labels": int(len(y_all)),
                                                                    "lambda": j["meta"]["personal"]["lambda"], "test": test,
                                                                    "class_counts": np.bincount(y_all, minlength=base.K).tolist()}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("zips", nargs="+", type=Path)
    ap.add_argument("--shift", action="append", default=[], help="PID:film:target:delta, e.g. HYUNG:the-deadly-companion:arousal:-2")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--splits", type=int, default=200, help="random half splits for the spread")
    ap.add_argument("--out", type=Path, default=OUT)
    ap.add_argument("--cache", type=Path, help="pickle of the feature rows per viewing, reused when present")
    ap.add_argument("--select-from", type=Path, help="an earlier results.json: skip the evaluation and only refit the final models")
    a = ap.parse_args()
    shifts = [(s.split(":")[0].upper(), s.split(":")[1], s.split(":")[2], int(s.split(":")[3])) for s in a.shift]
    t_start = time.time()

    views = [load_viewing(p, shifts) for p in a.zips]
    cache = {}
    if a.cache and a.cache.exists():
        cache = pickle.loads(a.cache.read_bytes())
    for v in views:
        if v["file"] not in cache:
            cache[v["file"]] = {w: features(v, w) for w in (60, 300)}
        v["_f"] = cache[v["file"]]
        for f in v["_f"].values():  # rating rows again (the shifts and merging may differ from the cached run)
            f["lab_rows"] = np.asarray([(lambda i: i if i >= 0 and f["usable"][i] else -1)(int(np.searchsorted(f["ends"], lab["t"], "right") - 1))
                                        for lab in v["ratings"]])
    if a.cache:
        a.cache.write_bytes(pickle.dumps(cache))
    people = sorted({v["pid"] for v in views})
    report = {"created": time.strftime("%Y-%m-%d %H:%M"), "shifts": a.shift, "seed": a.seed, "splits": a.splits, "high_is": f"rating >= {HIGH}",
              "viewings": [{"pid": v["pid"], "film": v["film"], "ratings_raw": v["ratings_raw"], "ratings": len(v["ratings"]),
                            "usable_5min": int((v["_f"][300]["lab_rows"] >= 0).sum()), "usable_1min": int((v["_f"][60]["lab_rows"] >= 0).sum()),
                            "baseline_rows_1min": int(v["_f"][60]["is_base"].sum()), "baseline_rows_5min": int(v["_f"][300]["is_base"].sum()),
                            "channel": v["_f"][60]["channel"]} for v in views],
              "results": {}, "final": {}}
    if a.select_from:
        old = json.loads(a.select_from.read_text(encoding="utf-8"))
        report |= {k: old[k] for k in ("results", "splits", "seed", "high_is") if k in old} | {"final": {}, "refit_only": True}
        for model_key, paths in BASES.items():
            for target, path in paths.items():
                base = Base(path)
                for pid in people:
                    pv = [v for v in views if v["pid"] == pid]
                    d_day, d_base = person_data(pv, base, "day"), person_data(pv, base, "baseline")
                    summ = old["results"][model_key][target][pid]["random_splits"]
                    for m in summ:
                        for k in summ[m]:
                            summ[m][k]["mean"] = np.nan if summ[m][k]["mean"] is None else summ[m][k]["mean"]
                    save_final(base, path, pid, d_day, d_base, target, summ, sorted(set(d_day["film"])), model_key, report, a)
        a.out.mkdir(parents=True, exist_ok=True)
        (a.out / "results.json").write_text(json.dumps(report, indent=1, default=lambda x: None if isinstance(x, float) and not np.isfinite(x) else x), encoding="utf-8")
        print(json.dumps(report["final"], indent=1))
        return
    rng = np.random.default_rng(a.seed)
    for model_key, paths in BASES.items():
        for target, path in paths.items():
            base = Base(path)
            res = report["results"].setdefault(model_key, {}).setdefault(target, {})
            pooled = {m: {"P": [], "y": [], "r": [], "f": []} for m in METHODS}
            for pid in people:
                pv = [v for v in views if v["pid"] == pid]
                d_day, d_base = person_data(pv, base, "day"), person_data(pv, base, "baseline")
                n = len(d_day["film"])
                strata = np.char.add(d_day["film"], np.where(d_day["rating"][target] >= HIGH, ":high", ":low"))
                # 1. one seeded random half, stratified
                tr = half_split(strata, rng)
                seeded = evaluate(d_day, d_base, base, target, tr, ~tr)
                # 2. spread over many random halves (lambda chosen inside each split)
                spread = {m: {"macro": [], "high_low": [], "hl_film": []} for m in METHODS}
                srng = np.random.default_rng(a.seed + 1)
                for _ in range(a.splits):
                    t2 = half_split(strata, srng)
                    e = evaluate(d_day, d_base, base, target, t2, ~t2)
                    for m in METHODS:
                        for k in spread[m]:
                            spread[m][k].append(e[m][k])
                summ = {m: {k: {"mean": float(np.nanmean(x)), "sd": float(np.nanstd(x)), "valid": int(np.isfinite(x).sum())}
                            for k, x in spread[m].items()} for m in METHODS}
                for m in ("offset", "finetune"):
                    for k in spread[m]:
                        a1, a0 = np.asarray(spread[m][k]), np.asarray(spread["base_day"][k])
                        ok = np.isfinite(a1) & np.isfinite(a0)
                        summ[m][k]["beats_base_share"] = float((a1[ok] > a0[ok]).mean()) if ok.any() else None
                # 3. stricter: fit on one film, test on the other
                films = sorted(set(d_day["film"]))
                by_film = {}
                for f_test in films:
                    te = d_day["film"] == f_test
                    by_film[f_test] = evaluate(d_day, d_base, base, target, ~te, te)
                res[pid] = {"labels": n, "strata": {g: int((strata == g).sum()) for g in np.unique(strata)}, "seeded_split": {"fit": int(tr.sum()), "test": int((~tr).sum()), **seeded},
                            "random_splits": summ, "film_held_out": by_film}
                # pooled seeded predictions across people
                for m in METHODS:
                    d = d_day if m == "base_day" else d_base
                    Z, r = d["Z"], d["rating"][target]
                    y = base.cls(r)
                    kind = "base" if m.startswith("base") else m
                    W, b, _ = fit(base, Z[tr], y[tr], kind)
                    P = np.zeros(((~tr).sum(), base.K))
                    P[:, base.m.class_index] = softmax(Z[~tr] @ W.T + b)
                    pooled[m]["P"].append(P), pooled[m]["y"].append(y[~tr]), pooled[m]["r"].append(r[~tr]), pooled[m]["f"].append(pid + d["film"][~tr])
                save_final(base, path, pid, d_day, d_base, target, summ, films, model_key, report, a)
            res["pooled_seeded"] = {m: scores(np.vstack(pooled[m]["P"]), np.concatenate(pooled[m]["y"]), np.concatenate(pooled[m]["r"]), base.m.centers, np.concatenate(pooled[m]["f"]))
                                    for m in METHODS}
            print(f"done {model_key} {target} ({time.time() - t_start:.0f} s)", flush=True)
    a.out.mkdir(parents=True, exist_ok=True)
    (a.out / "results.json").write_text(json.dumps(report, indent=1, default=lambda x: None if isinstance(x, float) and not np.isfinite(x) else x), encoding="utf-8")
    print(json.dumps(report["viewings"], indent=1))
    print(f"wrote {a.out / 'results.json'}")


if __name__ == "__main__":
    main()
