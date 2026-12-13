"""The single agent's tools, as plain functions over the day file and the request (no model here, so they are tested on
their own). Each returns (output, note): the output goes to the agent; the note is what the person may see while it
works (the swirl), or "" for nothing.

Code decides what each tool may give: the film card holds film data only, the scene is held back until the person has
said what they remember, the arousal estimate always carries how weak it is, and avoided topics are checked here too.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

import numpy as np

from pilot import config as C

from . import usermodel as U
from .data import Day

# Nothing about the body or ratings before the sketch (the TS app's BEFORE_SKETCH_FORBIDDEN)
BEFORE_SKETCH_FORBIDDEN = re.compile(r"\d|\b(heart|pulse|body|rated|rating|check-?in|recorded)\b", re.I)
AVOID_STOP = set("""about that this with what have from they them their really things stuff anything something much very rather reflect
talk topic topics would just like some more most lately right none nothing last first other myself everything""".split())


@dataclass
class Ctx:
    day: Day
    pid: str
    date: str
    profile: dict = field(default_factory=dict)
    candidates: list[dict] = field(default_factory=list)  # from the app: {id, can_reflect_on, rule_rank, rule_score, listed_by_them, pattern}
    patterns: list[dict] = field(default_factory=list)
    listed: list[str] = field(default_factory=list)
    exclude: list[str] = field(default_factory=list)
    episode_id: str | None = None
    conversation: list[dict] = field(default_factory=list)  # [{role: user|agent, text}]
    sketch_note: str = ""


def _event(ctx: Ctx, eid: str) -> dict:
    e = ctx.day.event(str(eid))
    if not e:
        raise ValueError(f"No event {eid} on this day; use an id from get_candidates")
    return e


def avoid_topics(ctx: Ctx) -> list[str]:
    b = ctx.profile.get("baseline") or {}
    return [t for t in (b.get("avoid_topics") or []) if t]


def touches_avoided(e: dict, topics: list[str]) -> list[str]:
    """Words (4+ letters) of the avoided topics found in the event's title, summary, film or scene."""
    words = {w for t in topics for w in re.findall(r"[a-z]{4,}", t.lower())} - AVOID_STOP
    scene = e.get("film_scene") or {}
    text = " ".join([e.get("title", ""), e.get("summary", ""), (e.get("film") or {}).get("title", ""),
                     " ".join(scene.get("story", [])), " ".join(scene.get("screen", [])), " ".join(scene.get("dialogue", []))]).lower()
    return sorted(w for w in words if re.search(rf"\b{w}\b", text))


# ---------------------------------------------------------------- session start (plan)

def get_candidates(ctx: Ctx) -> tuple[dict, str]:
    """Every event the app offers (the films not yet reflected on, from any upload) with what the app's rule thinks of it and
    what code found in the person's reaction."""
    by = {c["id"]: c for c in ctx.candidates}
    out = []
    for e in ctx.day.events:
        if by and e["id"] not in by:  # a film already reflected on, or one the app does not offer
            continue
        c = by.get(e["id"], {})
        rx = e.get("reaction", {})
        hr = rx.get("heart_rate") or {}
        est = rx.get("arousal_estimate") or {}
        out.append({**ctx.day.brief(e),
                    "can_reflect_on": bool(c.get("can_reflect_on")) and e["id"] not in ctx.exclude,
                    **({"already_chosen": True} if e["id"] in ctx.exclude else {}),
                    "listed_by_them": c.get("listed_by_them"),
                    "rule_rank": c.get("rule_rank"), "rule_score": c.get("rule_score"), "pattern": c.get("pattern"),
                    "code_scores": {"heart_rate_z": hr.get("z"), "arousal_estimate_peak": est.get("arousal_peak"),
                                    "mismatches": len(rx.get("mismatches", [])), "lines_said": len(rx.get("said", [])),
                                    "ratings": len(rx.get("ratings", []))}})
    return {"events": out, "note": "rule_rank is the app's own ranking (1 = its pick). code_scores are hints computed in code."}, \
        "Gathering the moments of your film"


def get_profile(ctx: Ctx) -> tuple[dict, str]:
    p = ctx.profile
    b = p.get("baseline") or {}
    return {"traits": p.get("traits") or {}, "summary": p.get("summary"), "avoid_topics": avoid_topics(ctx),
            "life_context": b.get("life_context"), "state_when_they_started": b.get("state"),
            "scales": {k: b[k] for k in ("personality", "emotion_regulation", "immersion") if b.get(k)},
            "insights_from_earlier_reflections": p.get("insights", [])[-8:],
            "user_model": U.view(p.get("user_model")),
            "note": "From their baseline survey and earlier reflections. Traits are self-reports, not facts."}, "Remembering what you told us"


def check_avoid(ctx: Ctx, episode_id: str) -> tuple[dict, str]:
    e = _event(ctx, episode_id)
    topics = avoid_topics(ctx)
    hit = touches_avoided(e, topics)
    return {"episode_id": e["id"], "avoid_topics": topics, "touches": bool(hit), "matched_words": hit,
            "note": "Code checks shared words only; judge the meaning yourself too. A moment that touches a topic is never chosen."}, ""


def get_patterns(ctx: Ctx) -> tuple[dict, str]:
    return {"patterns": ctx.patterns, "note": "Hunches from earlier days, tested in code. Offer at most one, as a question."}, \
        "Remembering your earlier days" if ctx.patterns else ""


def check_plan(ctx: Ctx, order: list) -> list[dict]:
    """The plan, validated: raises ValueError with what to fix."""
    if not isinstance(order, list) or not order:
        raise ValueError("order must be a non-empty list of {episode_id, reason, why, pattern_id}")
    ok = {c["id"] for c in ctx.candidates if c.get("can_reflect_on")} - set(ctx.exclude)
    topics = avoid_topics(ctx)
    out, seen = [], set()
    for i, x in enumerate(order[:C.AGENT_PLAN_MAX]):
        if not isinstance(x, dict):
            raise ValueError(f"item {i + 1} must be an object")
        eid = str(x.get("episode_id", ""))
        if eid not in ok:
            raise ValueError(f"item {i + 1}: {eid} cannot be reflected on (use can_reflect_on: true from get_candidates)")
        if eid in seen:
            raise ValueError(f"item {i + 1}: {eid} is listed twice")
        if hit := touches_avoided(_event(ctx, eid), topics):
            raise ValueError(f"item {i + 1}: {eid} touches a topic they would rather not reflect on ({', '.join(hit)}); leave it out")
        reason = str(x.get("reason", "")).strip()
        if not reason or BEFORE_SKETCH_FORBIDDEN.search(reason) or len(reason.split()) > 25:
            raise ValueError(f"item {i + 1}: the reason must be under 20 plain words with no numbers and nothing about their body, "
                             "heart, ratings or recordings (they have not drawn the moment yet)")
        seen.add(eid)
        out.append({"episode_id": eid, "reason": reason, "why": str(x.get("why", "")), "pattern_id": x.get("pattern_id") or None})
    return out


# ---------------------------------------------------------------- conversation (and planning)

def get_their_reaction(ctx: Ctx, episode_id: str) -> tuple[dict, str]:
    """What the person said, showed and rated during the event, with their heart rate and the estimate."""
    e = _event(ctx, episode_id)
    rx = dict(e.get("reaction", {}))
    for k in ("said", "heard", "others_said", "face", "ratings"):
        if k in rx:
            rx[k] = [{**x, "time": ctx.day.clock(x["t"])} for x in rx[k]]
            for x in rx[k]:
                x.pop("t", None)
    if "heart_rate" in rx:
        rx["heart_rate"] = {**rx["heart_rate"], "peak_time": ctx.day.clock(rx["heart_rate"]["peak_t"])}
        rx["heart_rate"].pop("peak_t", None)
    if "arousal_estimate" in rx:
        rx["arousal_estimate"] = {**rx["arousal_estimate"], "how_far_to_trust": _acc(ctx.day.doc.get("emotion_est") or {})["plain"]}
    rx["sources"] = {"said": "speech-to-text of their own microphone", "heard": "the room's sound (film and them mixed)",
                     "face": "descriptions of their webcam or Zoom thumbnail", "ratings": "1-5, given while watching (mark: their own, asked: prompted)"}
    if "others_said" in rx:
        rx["sources"]["others_said"] = ("what the others watching with them in the Zoom call said (Zoom's transcript, by first name): "
                                        "never their own words or feelings, only what they heard")
        rx["sources"]["face"] += " (in a group call, only while they were speaking)"
    return {"episode_id": e["id"], "time": f"{ctx.day.clock(e['start'])}-{ctx.day.clock(e['end'])}", **rx}, \
        "Looking at how you reacted" if ctx.episode_id is None else ""


def get_scene(ctx: Ctx, episode_id: str) -> tuple[dict, str]:
    """The film card: what the film showed and said then. Film data only. In a conversation, only after their own account."""
    e = _event(ctx, episode_id)
    if ctx.episode_id is not None and not own_account(ctx):
        return {"available": False, "note": "Not yet: ask what they remember of this moment themselves first. The film's "
                                            "scene can help only after their own account."}, ""
    film = e.get("film") or {}
    card = e.get("film_scene")
    return {"episode_id": e["id"], "film": {k: film[k] for k in ("title", "year", "genres", "director", "overview") if film.get(k)},
            "characters": [c["name"] for c in film.get("characters", [])][:12] or (card or {}).get("characters", []),
            "scene": card or "nothing known about the film at this point beyond the event summary",
            "summary": e.get("summary"),
            "stills": [{"frame_index": i, "time": ctx.day.clock(k["t"]), "where": ("near the start", "in the middle", "near the end")[min(2, round(2 * i / max(1, len(kf) - 1)))]}
                       for kf in [((e.get("video") or {}).get("keyframes") or [])] for i, k in enumerate(kf)],
            "can_cut": bool((e.get("video") or {}).get("cut")),
            "clip_of_whole_moment": bool((e.get("video") or {}).get("src")),
            "note": "The film, not the person: never present it as what they felt. Ask about how they saw it then. "
                    "A still can be shown with show_evidence_card (type frame, frame_index, at null)."
                    + (" You can also cut the film yourself: show_evidence_card type frame or clip with at = a film time "
                       "(\"m:ss\") from scene.timeline, to show exactly the line or shot that matters to what they said. "
                       "A clip with at null plays the whole moment." if (e.get("video") or {}).get("cut") else "")}, \
        "Recalling the film" if ctx.episode_id is None else ""


def _acc(est: dict, target: str = "arousal") -> dict:
    """The model's accuracy as recorded when the day was processed (the model files need not be here): the person's own
    held-out test when they have their own models, else the general model's."""
    return (est.get("accuracy") or {}).get(target) or C.EMOTION_ACCURACY[target]


def body_arousal(ctx: Ctx, episode_id: str) -> tuple[dict, str]:
    """Minute by minute: heart rate and the emotion model's arousal estimate (1-5) through the event, and the valence
    estimate when the person has their own models (the general valence model is at chance and is left out)."""
    e = _event(ctx, episode_id)
    est = ctx.day.doc.get("emotion_est") or {}
    hr = (ctx.day.doc.get("signals", {}).get("hr") or {}).get("samples", [])
    personal = bool(est.get("personal_model"))
    rows = []
    for u, a, v in est.get("samples", []):
        if e["start"] < u <= e["end"] + 60:
            h = [x for t, x in hr if u - 60 <= t < u]
            rows.append({"minute_ending": ctx.day.clock(u), "arousal_estimate": a, **({"valence_estimate": v} if personal else {}),
                         "heart_rate": round(float(np.mean(h)), 1) if h else None})
    if not rows:
        h = [(t, v) for t, v in hr if e["start"] <= t < e["end"]]
        by_min = {}
        for t, v in h:
            by_min.setdefault(int(t // 60), []).append(v)
        rows = [{"minute": ctx.day.clock(m * 60), "heart_rate": round(float(np.mean(v)), 1)} for m, v in sorted(by_min.items())]
    return {"episode_id": e["id"], "minutes": rows,
            "estimate": {"available": bool(est.get("samples")), "scale": "1 calm to 5 aroused, relative to this person's day",
                         "how_far_to_trust": _acc(est)["plain"], "accuracy": _acc(est),
                         "window": f"each minute's estimate covers the {round((est.get('window_s') or 300) / 60)} minute(s) before it, so it lags",
                         "valence": ({"scale": "1 unpleasant to 5 pleasant", "how_far_to_trust": _acc(est, "valence")["plain"], "accuracy": _acc(est, "valence")}
                                     if personal else "not estimated (at chance)"),
                         **({"whose_model": est["personal_model"]["plain"]} if personal else {})},
            "note": est.get("note") or C.EMOTION_NOTE}, "Reading your heart rate" if ctx.episode_id is None else ""


def find_mismatches(ctx: Ctx, episode_id: str | None = None) -> tuple[dict, str]:
    """Ratings that disagree with the body, across the day or in one event."""
    mm = [x for x in ctx.day.doc.get("mismatches", []) if episode_id in (None, "", x.get("episode_id"))]
    return {"mismatches": [{"time": ctx.day.clock(x["t"]), "episode_id": x.get("episode_id"), "kind": x["kind"], "rated": x["rated"],
                            "body": x["body"], "both_measures_agree": x.get("agree") == 2, "source": x.get("source")} for x in mm],
            "note": "A rating at one end of the scale while heart rate or the arousal estimate sat at the other. The body measures "
                    "are weak: a mismatch is a question to ask, not an error in their rating."}, \
        "Comparing your ratings with your heart" if ctx.episode_id is None else ""


def own_account(ctx: Ctx) -> bool:
    """Whether the person has said what they remember of the moment themselves (a chat message, or a note with the sketch)."""
    return bool(ctx.sketch_note.strip()) or any(m.get("role") == "user" and len(m.get("text", "").split()) >= 3 for m in ctx.conversation)


def processing_digest(ctx: Ctx, episode_id: str) -> dict:
    """What processing found for the moment, given to the reply agent by default (it can still ask the tools for more)."""
    e = _event(ctx, episode_id)
    rx = e.get("reaction", {})
    out = {"summary": e.get("summary"), "film": (e.get("film") or {}).get("title")}
    if r := rx.get("ratings"):
        out["their_ratings_while_watching"] = [{"time": ctx.day.clock(x["t"]), "valence": x["valence"], "arousal": x["arousal"], "source": x["source"]} for x in r]
    if h := rx.get("heart_rate"):
        out["heart_rate"] = {"mean": h["mean"], "peak": h["peak"], "peak_time": ctx.day.clock(h["peak_t"]), "vs_their_day": h.get("z")}
    if a := rx.get("arousal_estimate"):
        out["arousal_estimate"] = {**a, "peak_time": ctx.day.clock(a["peak_t"]), "how_far_to_trust": _acc(ctx.day.doc.get("emotion_est") or {})["plain"]}
        out["arousal_estimate"].pop("peak_t", None)
    if m := rx.get("mismatches"):
        out["mismatches"] = [{"time": ctx.day.clock(x["t"]), "kind": x["kind"]} for x in m]
    if s := rx.get("said"):
        out["lines_they_said"] = len(s)
    return out
