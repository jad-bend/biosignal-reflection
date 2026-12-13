"""What processing hands the reflection agent besides the events, all computed in code:

    body_level    heart rate against the day's own level (z, from median and IQR)
    mismatches    ratings that disagree with the body (heart rate and the emotion model's arousal estimate)
    reaction      per event: what the participant said, their face, what was heard in the room, what the others in a group
                  call said, their ratings, heart rate peak, the arousal estimate, and the mismatches inside it
    film_card     per event: what the film showed and said then (film data only, never the participant's)
"""

from __future__ import annotations

import numpy as np

from . import config as C
from . import emotion as E


def hr_level(signals: dict) -> tuple[list[tuple[float, float]], float | None, float | None]:
    """(samples, median, spread) of the day's heart rate; spread is IQR / 1.349 (an SD robust to spikes)."""
    hr = [(float(t), float(v)) for t, v in signals.get("hr", {}).get("samples", [])]
    if len(hr) < 6:
        return hr, None, None
    v = np.array([x for _, x in hr])
    med = float(np.median(v))
    sd = float((np.percentile(v, 75) - np.percentile(v, 25)) / 1.349) or float(np.std(v)) or 1.0
    return hr, med, sd


def hr_z(hr: list, med: float | None, sd: float | None, s: float, t: float) -> float | None:
    if med is None:
        return None
    v = [x for u, x in hr if s <= u < t]
    return round((float(np.mean(v)) - med) / sd, 2) if v else None


def mismatches(labs: list[dict], signals: dict, est: dict | None, episodes: list[dict] | None = None) -> list[dict]:
    """Ratings at one end of the scale while the body sat clearly at the other (heart rate z, or the arousal estimate
    against its day median), and neither body measure pointing the rating's way."""
    hr, med, sd = hr_level(signals)
    m = C.MISMATCH
    samples = (est or {}).get("samples") or []
    est_med = float(np.median([a for _, a, _ in samples if a is not None])) if samples else None
    events = [e for e in (episodes or []) if e.get("level") == "event"]
    out = []
    for x in labs:
        a = x["arousal"]
        if m["rated_low"] < a < m["rated_high"]:
            continue
        half = m["around_s"] / 2
        z = hr_z(hr, med, sd, x["t"] - half, x["t"] + half)
        near = [v for u, v, _ in samples if x["t"] - half <= u - 60 < x["t"] + half and v is not None] if samples else []
        ea = round(float(np.mean(near)), 2) if near else None
        gap = round(ea - est_med, 2) if ea is not None and est_med is not None else None
        body_high = [b for b in ((z is not None and z >= m["hr_z"]), (gap is not None and gap >= m["arousal_est_gap"])) if b]
        body_low = [b for b in ((z is not None and z <= -m["hr_z"]), (gap is not None and gap <= -m["arousal_est_gap"])) if b]
        rated_high = a >= m["rated_high"]
        if rated_high and body_low and not body_high:
            kind = "rated aroused, body calm"
        elif not rated_high and body_high and not body_low:
            kind = "rated calm, body aroused"
        else:
            continue
        ep = next((e["id"] for e in events if e["start"] <= x["t"] < e["end"]), None)
        out.append({"t": int(x["t"]), "episode_id": ep, "kind": kind, "source": x["source"],
                    "rated": {"arousal": a, "valence": x["valence"]},
                    "body": {"hr_z": z, "arousal_est": ea, "arousal_est_vs_day": gap},
                    "agree": len(body_high or body_low)})  # 2: heart rate and the estimate both say so
    return out


def reaction(s: float, t: float, sp: dict, fr: dict, labs: list[dict], signals: dict, est: dict | None, mism: list[dict],
             eid: str | None = None) -> dict:
    """The participant's own reaction during [s, t): never the film's."""
    def inside(xs, key="t"):
        return [x for x in xs if s <= x[key] < t]
    hr, med, sd = hr_level(signals)
    out: dict = {}
    if said := inside(sp.get("you", []), "t0"):
        out["said"] = [{"t": int(x["t0"]), "text": x["text"]} for x in said]
    if heard := inside(sp.get("heard", []), "t0"):
        out["heard"] = [{"t": int(x["t0"]), "text": x["text"]} for x in heard][:20]
    if others := inside(sp.get("others", []), "t0"):  # a group call: never the participant's own words
        out["others_said"] = [{"t": int(x["t0"]), "who": x["who"], "text": x["text"]} for x in others][:30]
    if face := inside(fr.get("face", [])):
        out["face"] = [{"t": int(x["t"]), "text": x["text"]} for x in face]
    if rated := inside(labs):
        out["ratings"] = [{"t": int(x["t"]), "valence": x["valence"], "arousal": x["arousal"], "source": x["source"]} for x in rated]
    v = [(u, x) for u, x in hr if s <= u < t]
    if v and med is not None:
        k = int(np.argmax([x for _, x in v]))
        out["heart_rate"] = {"mean": round(float(np.mean([x for _, x in v])), 1), "peak": round(v[k][1], 1), "peak_t": int(v[k][0]),
                             "day_median": round(med, 1), "z": hr_z(hr, med, sd, s, t)}
    if b := E.at(est, s, t):
        out["arousal_estimate"] = b
    if mm := [x for x in mism if s <= x["t"] < t]:
        out["mismatches"] = [{**x, "episode_id": eid} for x in mm]
    return out


def film_card(s: float, t: float, sp: dict, fr: dict, movienet_scene: dict | None) -> dict | None:
    """What the film showed and said during [s, t): MovieNet's synopsis for a copyrighted film, else the frame
    descriptions and the film's own dialogue. Film only, never the participant's speech or face."""
    if movienet_scene:
        return {**movienet_scene}
    screen = [x["text"] for x in fr.get("screen", []) if s <= x["t"] < t]
    dialogue = [x["text"] for x in sp.get("film", []) if s <= x["t0"] < t]
    if not screen and not dialogue:
        return None
    step = max(1, len(screen) // 12)
    return {"screen": screen[::step][:12], "dialogue": dialogue[:40], "source": "screen"}
