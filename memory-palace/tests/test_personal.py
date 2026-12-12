"""pilot/personal.py: the per-person arousal model only ever learns from earlier films."""

import json

import numpy as np

from pilot import config as C
from pilot import personal as P


def _day(rng, start, n_min=60, n_lab=20, slope=1.0):
    """A film starting at `start` (unix s, with a fraction) whose ratings follow the first feature."""
    ends = start + 60 * np.arange(1, n_min + 1)
    z = rng.normal(size=(n_min, 8))
    samples = [[int(e), 3.0 + 0.05 * z[i, 1], None] for i, e in enumerate(ends)]
    idx = rng.choice(n_min - 2, n_lab, replace=False) + 1
    labs = [{"t": float(ends[i] - 30), "arousal": float(np.clip(3 + slope * z[i, 0], 1, 5)), "valence": 3.0,
             "source": "asked", "film": 1} for i in idx]
    film = {"index": 1, "title": "f", "start_unix": start, "end_unix": float(ends[-1])}
    est = {"samples": samples, "model": {"arousal": {"features": [f"F{k}" for k in range(8)]}}}
    return est, z.tolist(), labs, [film]


def test_first_film_is_general_and_never_trains_on_itself(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "INTERIM", tmp_path)
    rng = np.random.default_rng(0)
    est, z, labs, films = _day(rng, 1_800_000_000.7)
    before = [s[1] for s in est["samples"]]
    rep = P.personalise(est, z, labs, films, "P1", "2026-12-11", tmp_path / "P1" / "2026-12-11")
    assert rep["films"][0]["used"] is False and rep["films"][0]["trained_on"] == 0
    assert [s[1] for s in est["samples"]] == before == est["general_arousal"]
    saved = json.loads((tmp_path / "P1" / "2026-12-11" / P.PAIRS_FILE).read_text())
    assert len(saved["pairs"]) == 20


def test_later_film_learns_from_earlier_only_and_helps(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "INTERIM", tmp_path)
    rng = np.random.default_rng(1)
    for date, start in (("2026-12-11", 1_800_000_000.5), ("2026-12-12", 1_800_090_000.5)):
        est, z, labs, films = _day(rng, start, n_lab=40)
        rep = P.personalise(est, z, labs, films, "P1", date, tmp_path / "P1" / date)
    r = rep["films"][0]
    assert r["used"] and r["trained_on"] == 40 and r["from_films"] == ["2026-12-11 film 1"]
    assert r["check"]["r_personal"] > r["check"]["r_general"] + 0.2
    # reprocessing day 1 afterwards still ignores day 2 (a later film)
    est, z, labs, films = _day(rng, 1_800_000_000.5)
    assert P.personalise(est, z, labs, films, "P1", "2026-12-11", tmp_path / "P1" / "2026-12-11")["films"][0]["used"] is False


def test_few_ratings_stay_close_to_general():
    train = [{"rated": 3.0 + (i % 2), "general": 3.0, "z": [0.0] * 8, "film": 1, "date": "d"} for i in range(C.PERSONAL["min_pairs"])]
    m = P.fit(train)
    assert m and abs(m["theta"][0] - 1.0) < 1e-9 and np.allclose(m["theta"][1:], 0)
    assert P.fit(train[:-1]) is None
