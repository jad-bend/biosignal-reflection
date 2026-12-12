"""Each person's own arousal model: the general model (pilot/emotion.py) adjusted to their own ratings from EARLIER films.

    general estimate g (1-5) + the arousal model's normalised features z, at the minute of each rating
    -> rated arousal (1-5)  ~  centre + b * (g - mean g) + w . (z - mean z)
    fitted by ridge regression pulled towards the general model (b = 1, w = 0), so a few ratings move it only a little.

Only films that started before the one being estimated train its model: the film's own ratings never do, so "ratings that
disagree with the body" stays meaningful and every film is a held-out check of whether personalising helps (check()).
A person's first film, or one with too few earlier ratings (config.PERSONAL["min_pairs"]), keeps the general estimate.

Each processed day writes its rating/body pairs to <interim>/body_pairs.json; later days read them from there.
    python -m pilot.personal JAD      the check per film, in viewing order (is the personal model getting better?)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

from . import config as C

PAIRS_FILE = "body_pairs.json"


def pairs(samples: list, z: list, labs: list[dict], films: list[dict]) -> list[dict]:
    """One pair per rating with body minutes around it: {t, film, film_start, rated, general, z}."""
    if not samples:
        return []
    u = np.array([s[0] for s in samples], float)
    g = np.array([np.nan if s[1] is None else s[1] for s in samples], float)
    Z = np.asarray(z, float)
    out = []
    for x in labs:
        # minutes stamp the end of their window: the ones whose middle is within a minute of the rating
        near = (np.abs(u - 30 - x["t"]) <= C.PERSONAL["around_s"]) & np.isfinite(g)
        if not near.any():
            continue
        f = next((f for f in films if f["index"] == x["film"]), None)
        out.append({"t": int(x["t"]), "film": x["film"], "film_start": int(f["start_unix"]) if f else int(x["t"]),
                    "rated": float(x["arousal"]), "general": round(float(g[near].mean()), 3),
                    "z": [round(float(v), 4) for v in np.nanmean(Z[near], 0)]})
    return out


def earlier(pid: str, date: str, features: list[str], before: float) -> list[dict]:
    """This person's pairs from other processed days, from films that started before `before` (unix s)."""
    out = []
    for p in sorted((C.INTERIM / pid).glob(f"*/{PAIRS_FILE}")):
        if p.parent.name == date:
            continue
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if d.get("features") != features:  # pairs from another model's features cannot be mixed in
            continue
        out += [x | {"date": p.parent.name} for x in d.get("pairs", []) if x["film_start"] < before]
    return out


def fit(train: list[dict]) -> dict | None:
    """The personal model from earlier pairs, or None when there are too few of them."""
    if len(train) < C.PERSONAL["min_pairs"]:
        return None
    y = np.array([x["rated"] for x in train], float)
    X = np.c_[[x["general"] for x in train], [x["z"] for x in train]]
    mu = X.mean(0)
    Xc = X - mu
    prior = np.r_[1.0, np.zeros(X.shape[1] - 1)]  # = the general model
    lam = C.PERSONAL["ridge"]
    theta = np.linalg.solve(Xc.T @ Xc + lam * np.eye(X.shape[1]), Xc.T @ (y - y.mean()) + lam * prior)
    return {"centre": float(y.mean()), "mu": mu.tolist(), "theta": theta.tolist(), "n": len(train),
            "films": sorted({(x.get("date"), x["film"]) for x in train}, key=lambda k: (k[0] or "", k[1]))}


def predict(model: dict, general: np.ndarray, Z: np.ndarray) -> np.ndarray:
    X = np.c_[general, Z] - np.asarray(model["mu"])
    return np.clip(model["centre"] + X @ np.asarray(model["theta"]), 1.0, 5.0)


def _spearman(a, b) -> float | None:
    a, b = np.asarray(a, float), np.asarray(b, float)
    if len(a) < 5 or np.std(a) == 0 or np.std(b) == 0:
        return None
    ra, rb = np.argsort(np.argsort(a)), np.argsort(np.argsort(b))
    return round(float(np.corrcoef(ra, rb)[0, 1]), 3)


def check(model: dict | None, film_pairs: list[dict]) -> dict:
    """How well the general and the personal estimate follow this film's own ratings (never used to fit either)."""
    y = [x["rated"] for x in film_pairs]
    g = np.array([x["general"] for x in film_pairs], float)
    out = {"n": len(y), "r_general": _spearman(g, y)}
    if model and film_pairs:
        p = predict(model, g, np.array([x["z"] for x in film_pairs], float))
        out |= {"r_personal": _spearman(p, y), "mae_personal": round(float(np.mean(np.abs(p - y))), 3)}
    return out


def personalise(est: dict, z: list, labs: list[dict], films: list[dict], pid: str, date: str, interim: Path) -> dict:
    """Replace the general arousal in est["samples"] film by film with the personal model trained on earlier films;
    keep the general one in est["general_arousal"]; write this day's pairs for later days. Returns est["personal"]."""
    samples = est["samples"]
    features = est["model"]["arousal"]["features"]
    today = pairs(samples, z, labs, films)
    interim.mkdir(parents=True, exist_ok=True)
    est["general_arousal"] = [s[1] for s in samples]
    u = np.array([s[0] for s in samples], float)
    g = np.array([np.nan if s[1] is None else s[1] for s in samples], float)
    Z = np.asarray(z, float)
    report = []
    for f in sorted(films, key=lambda f: f["start_unix"]):
        start = int(f["start_unix"])  # as stored in the pairs: a film is never "earlier" than itself
        train = earlier(pid, date, features, start) + [x | {"date": date} for x in today if x["film_start"] < start]
        model = fit(train)
        mine = [x for x in today if x["film"] == f["index"]]
        row = {"film": f["index"], "title": f.get("title"), "trained_on": len(train),
               "from_films": [f"{d} film {n}" for d, n in model["films"]] if model else [], "used": bool(model),
               "check": check(model, mine)}
        if model:
            inside = (u >= f["start_unix"] - C.MARGIN_S) & (u <= f["end_unix"] + C.MARGIN_S + 60) & np.isfinite(g)
            p = predict(model, g[inside], Z[inside])
            for i, v in zip(np.nonzero(inside)[0], p):
                samples[i][1] = round(float(v), 2)
        report.append(row)
    (interim / PAIRS_FILE).write_text(json.dumps({"pid": pid, "date": date, "features": features, "pairs": today,
                                                  "checks": report}, indent=1), encoding="utf-8")
    used = [r for r in report if r["used"]]
    est["personal"] = {"films": report, "plain": (
        f"Adjusted to this person's own ratings from {used[0]['trained_on']} ratings in earlier films" if used else
        "The general model only: no earlier films with enough ratings to adjust it to this person yet")}
    return est["personal"]


def trend(pid: str) -> list[dict]:
    """Every processed film's check, in viewing order."""
    rows = []
    for p in sorted((C.INTERIM / pid).glob(f"*/{PAIRS_FILE}")):
        d = json.loads(p.read_text(encoding="utf-8"))
        rows += [{"date": p.parent.name} | r for r in d.get("checks", [])]
    return rows


if __name__ == "__main__":
    for r in trend(sys.argv[1]):
        c = r["check"]
        print(f"{r['date']} film {r['film']} {r.get('title') or '':<24} {c['n']:>3} ratings  "
              f"general r={c.get('r_general')}  personal r={c.get('r_personal', '-')}  (trained on {r['trained_on']})")
