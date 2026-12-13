"""A participant's own emotion models (tools/personalize_emotion.py) are found by their id and used film by film."""

import json
from pathlib import Path

import numpy as np

from pilot import config as C
from pilot import emotion as E
from pilot import process as P

FEATS = ["HR", "MeanNN", "MedianNN", "RMSSD", "SDSD", "pNN50", "pNN20", "SD1"]


def _model(path: Path, target: str, norm_mode: str, variant: str, test: dict) -> None:
    """A stand-in 7-class model: arousal and valence both rise with heart rate."""
    coef = [[(k - 3) * (0.8 if f == "HR" else 0.0) for f in FEATS] for k in range(7)]
    meta = {"kind": "logistic_regression", "target": target, "classes": 7, "features": FEATS, "class_index": list(range(7)),
            "window_s": 300, "norm_mode": norm_mode,
            "personal": {"pid": "P1", "variant": variant, "method": variant, "labels": 40, "films": ["a"], "test": test}}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"meta": meta, "mean": [0] * 8, "scale": [1] * 8, "coef": coef, "intercept": [0] * 7}), encoding="utf-8")


def _recording(d: Path, t0: float, t1: float, bpm_at) -> None:
    """Biosignal Live's ppg.csv and hr.csv: a pulse whose rate follows bpm_at(t)."""
    d.mkdir(parents=True, exist_ok=True)
    fs, rng = 25, np.random.default_rng(1)
    t = np.arange(t0, t1, 1 / fs)
    bpm = np.array([bpm_at(x) for x in t])
    phase = np.cumsum(bpm / 60 / fs)
    x = 2_000_000 - 4000 * np.clip(np.sin(2 * np.pi * phase), 0, None) ** 3 + 80 * rng.standard_normal(len(t))
    (d / "ppg.csv").write_text("t,t_watch,ppg,ppg_b,ppg_c\n" + "".join(f"{int(a * 1000)},0,{v:.0f},{v + 6e5:.0f},{v + 6.1e5:.0f}\n"
                                                                        for a, v in zip(t, x)), encoding="utf-8")
    (d / "hr.csv").write_text("t,t_watch,bpm,status\n" + "".join(f"{int(s * 1000)},0,{bpm_at(s):.1f},3\n" for s in range(int(t0), int(t1))),
                              encoding="utf-8")


def test_personal_models_are_found_by_participant_id_and_need_both_targets(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "EMOTION_PERSONAL_DIR", tmp_path)
    assert E.load_personal("P1") == {}
    _model(tmp_path / "P1" / "arousal_7class.lr.json", "arousal", "baseline", "offset", {"macro": 0.8, "high_low": 0.88})
    assert E.load_personal("P1") == {}  # half a pair would mix personal and general models
    _model(tmp_path / "P1" / "valence_7class.lr.json", "valence", "day", "base_day", {"macro": 0.5, "high_low": 0.5})
    got = E.load_personal("p1")
    assert set(got) == {"arousal", "valence"} and got["arousal"].meta["norm_mode"] == "baseline"


def test_baseline_rows_and_centring():
    ends = 1000.0 + 60 * np.arange(12)  # windows of 300 s ending every minute
    base = E.baseline_rows(ends, 300, (700.0, 1000.0))
    assert base.tolist() == [True] + [False] * 11
    assert not E.baseline_rows(ends, 300, None).any()
    rows = np.c_[np.r_[60.0, np.full(11, 80.0)], np.arange(12.0)]
    usable = np.ones(12, bool)
    day, centred = E.normalise(rows, usable), E.normalise(rows, usable, base)
    assert day[1, 0] == 0.0 and centred[1, 0] > 0  # the film sits above the resting baseline
    assert np.allclose(centred[:, 1] - day[:, 1], centred[0, 1] - day[0, 1])  # same scale, another centre


def test_each_film_uses_the_participants_models_centred_on_its_own_baseline(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "EMOTION_PERSONAL_DIR", tmp_path / "personal")
    monkeypatch.setattr(C, "EMOTION_MIN_CALIBRATION_MIN", 3)
    _model(tmp_path / "personal" / "P1" / "arousal_7class.lr.json", "arousal", "baseline", "offset", {"macro": 0.8, "high_low": 0.88})
    _model(tmp_path / "personal" / "P1" / "valence_7class.lr.json", "valence", "day", "base_day", {"macro": 0.5, "high_low": 0.5})
    t0 = 1_800_000_000.0
    # a 5-minute rest at 62 bpm, then 25 minutes of film at 80 to 100 bpm
    _recording(tmp_path / "rec1", t0, t0 + 1800, lambda t: 62.0 if t < t0 + 300 else 90 + 10 * np.sin((t - t0) / 120))
    films = [{"index": 1, "start_unix": t0 + 360, "end_unix": t0 + 1740,
              "viewing": {"recordings": [str(tmp_path / "rec1")], "baseline": {"from": t0 * 1000, "to": (t0 + 300) * 1000}}}]

    class St:
        warnings: list = []

        def warn(self, m):
            self.warnings.append(m)

    est = P.body_estimate(films, [], St(), "P1", "2026-12-11", tmp_path / "interim")
    assert est["personal_model"]["models"]["arousal"]["variant"] == "offset" and "personal" not in est  # not the ridge adjustment
    assert est["per_film"][0]["normalised"] == {"arousal": "baseline", "valence": "day"}
    assert est["model"]["arousal"]["file"] == "personal/P1/arousal_7class.lr.json"
    a = [x[1] for x in est["samples"]]
    v = [x[2] for x in est["samples"]]
    assert est["samples"] and all(films[0]["start_unix"] - C.MARGIN_S <= x[0] <= films[0]["end_unix"] + C.MARGIN_S + 60 for x in est["samples"])
    assert np.mean(a) > np.mean(v)  # centred on the calm rest, the film reads as aroused; the day-centred valence does not
    assert est["accuracy"]["arousal"]["personal_test_auroc_high_vs_low"] == 0.88
    assert "better than chance" in est["accuracy"]["arousal"]["plain"] and "chance" in est["accuracy"]["valence"]["plain"]
    assert not (tmp_path / "interim" / "body_pairs.json").exists()


def test_trust_words_use_the_weaker_of_overall_and_within_film():
    # MANASI's 7-class arousal: above chance overall, at chance within a film
    assert P.trust_words({"high_low": 0.615, "hl_film": 0.518}).startswith("no better than chance at telling this person's higher and lower ratings apart within a film")
    assert P.trust_words({"high_low": 0.875, "hl_film": 0.756}).startswith("better than chance")
    assert P.trust_words({"high_low": 0.687, "hl_film": 0.632}) == "a little better than chance for this person"
    assert P.trust_words({"high_low": 0.6}) == "a little better than chance for this person"
    assert P.trust_words({}) == "not tested on this person's own ratings"


def test_personal_models_fall_back_to_the_committed_copy(tmp_path, monkeypatch):
    # hosted: the bucket has no personal models, the image has the repo's copy
    monkeypatch.setattr(C, "EMOTION_PERSONAL_DIR", tmp_path / "bucket" / "personal")
    monkeypatch.setattr(C, "EMOTION_PERSONAL_REPO_DIR", tmp_path / "repo" / "personal")
    _model(tmp_path / "repo" / "personal" / "P9" / "arousal_7class.lr.json", "arousal", "baseline", "offset", {"high_low": 0.8})
    _model(tmp_path / "repo" / "personal" / "P9" / "valence_7class.lr.json", "valence", "day", "base_day", {"high_low": 0.5})
    assert set(E.load_personal("p9")) == {"arousal", "valence"}
    assert E.load_personal("P8") == {}


def test_the_more_recently_fitted_personal_models_win(tmp_path, monkeypatch):
    # hosted: an older copy in the bucket must not hide a refit committed to the repo
    monkeypatch.setattr(C, "EMOTION_PERSONAL_DIR", tmp_path / "bucket" / "personal")
    monkeypatch.setattr(C, "EMOTION_PERSONAL_REPO_DIR", tmp_path / "repo" / "personal")

    def pair(where: str, variant: str, created: str):
        for t in ("arousal", "valence"):
            p = tmp_path / where / "personal" / "P9" / f"{t}_7class.lr.json"
            _model(p, t, "baseline", variant, {"high_low": 0.6})
            j = json.loads(p.read_text(encoding="utf-8"))
            j["meta"]["personal"]["created"] = created
            p.write_text(json.dumps(j), encoding="utf-8")
    pair("bucket", "offset", "2026-12-12 17:54")
    pair("repo", "finetune", "2026-12-13 15:26")
    assert E.load_personal("P9")["arousal"].meta["personal"]["variant"] == "finetune"
    pair("repo", "finetune", "2026-12-12 17:54")  # a tie: the data folder's
    assert E.load_personal("P9")["arousal"].meta["personal"]["variant"] == "offset"
