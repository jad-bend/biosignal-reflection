"""Scoring outside the agent: what each pilot reflection session achieved, computed after the fact from the saved
session (data/sessions/<id>.json, written by the app) and the day file. No agent grades its own work here.

    drawing vs body    the app's accuracy profile of the sketch before and after the chat, and the change
    drawing vs estimate  (two lines) each line, calm to excited and unpleasant to pleasant, against the emotion
                       models' estimate before and after, and how far the second recall moved toward it
    granularity        semantic and emotional granularity kept apart. Semantic: the internal details about what happened
                       (event, time, place, perceptual; the app's Autobiographical Interview detail score) before and
                       after, and in the chat. Emotional: the detail score's emotion and thought details, and the emotion
                       vocabulary of their own words (agent/emotion_words.py: different and specific emotion words, their
                       level, and which words they took from the guide)
    feeling recall     their feeling rating at the sketch (1-5) against their ratings while watching; their drawn
                       intensity against their rated arousal
    film recall        each film detail in their own words checked against the film card, by one fixed model call
                       (correct / wrong / not checkable); never their feelings, only what the film showed or said
    agent              which agent chose and replied; the plan's order against the rule's ranking and the film's
                       chronology; avoided-topic violations (should be 0); tool use; turn checks, regenerations,
                       fallbacks and reply latency

    python tools/score_pilot_sessions.py [--sessions data/sessions] [--no-llm]
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from pilot import config as C
from pilot import openai_api as AI

from . import emotion_words as EW
from . import tools as T
from .data import Day, load_profile

SCORES = C.DATA / "pilot" / "scores"

FILM_RECALL_PROMPT = """You check what a study participant remembered of a film scene against what is known about the scene.
List each detail of the FILM they mention (what happened, who did what, what was said or shown); leave out their own
feelings and thoughts. For each, say whether the film card supports it (correct), contradicts it (wrong), or does not
say (unknown). Judge only against the card."""

FILM_RECALL_SCHEMA = {"type": "object", "additionalProperties": False, "required": ["details"], "properties": {"details": {
    "type": "array", "items": {"type": "object", "additionalProperties": False, "required": ["text", "verdict", "why"], "properties": {
        "text": {"type": "string"}, "verdict": {"type": "string", "enum": ["correct", "wrong", "unknown"]}, "why": {"type": "string"}}}}}}


def _r(x, k=2):
    return None if x is None else round(float(x), k)


def _rank_corr(a: list[str], b: list[str]) -> float | None:
    """Spearman correlation of two orders over the ids they share (None with fewer than 3)."""
    common = [x for x in a if x in b]
    if len(common) < 3:
        return None
    ra = np.argsort(np.argsort([a.index(x) for x in common]))
    rb = np.argsort(np.argsort([b.index(x) for x in common]))
    return _r(np.corrcoef(ra, rb)[0, 1])


def drawing_vs_body(s: dict) -> dict:
    a, b = s.get("accuracy_before") or {}, s.get("accuracy_after") or {}
    pick = lambda p: {"shape_r": p.get("shape_r"), "peak_timing_error_min": (p.get("peak") or {}).get("timing_error_min"),  # noqa: E731
                      "end_gap": p.get("end_gap"), "intense_share_gap": (p.get("intense_share") or {}).get("gap")} if p else None
    return {"before": pick(a), "after": pick(b), "change": s.get("accuracy_change")}


def drawing_vs_estimate(s: dict) -> dict | None:
    """Two lines (pilot): each line against its estimate from the heart, before and after; change > 0 = the second
    recall sits closer to the estimate. None when the session had one line or no estimate."""
    est = s.get("emotion_curves")
    if s.get("sketch_scale") != "arousal" or not est:
        return None
    b, a = s.get("emotion_compare_before") or {}, s.get("emotion_compare_after") or {}
    pick = lambda c: {"mean_abs_gap": c["divergence"]["mean_abs_gap"], "mean_signed_gap": c["divergence"]["mean_signed_gap"],  # noqa: E731
                      "shape_r": (c.get("accuracy") or {}).get("shape_r"),
                      "peak_timing_error_min": ((c.get("accuracy") or {}).get("peak") or {}).get("timing_error_min")} if c else None
    out = {"personal_models": bool(est.get("personal"))}
    for k in ("arousal", "valence"):
        pb, pa = pick(b.get(k)), pick(a.get(k))
        out[k] = {"before": pb, "after": pa, "change": _r(pb["mean_abs_gap"] - pa["mean_abs_gap"], 3) if pb and pa else None}
    return out


def _gain(b, a):
    return a - b if a is not None and b is not None else None


def granularity(s: dict) -> dict:
    """All internal details (as before), then semantic granularity (what happened) and emotional granularity (how it
    felt) apart. Before is their first account (the note under the sketch), after the rewrite."""
    b, a = s.get("details_before") or {}, s.get("details_after") or {}
    users = [t for t in s.get("turns", []) if t.get("role") == "user" and not t.get("ready_signal")]
    chat = [t.get("details", {}).get("total_internal", 0) for t in users if t.get("details")]
    emo = lambda d: (d.get("internal") or {}).get("emotion_thought") if d else None  # noqa: E731
    sem = lambda d: d["total_internal"] - (emo(d) or 0) if d and d.get("total_internal") is not None else None  # noqa: E731
    vb = EW.vocabulary(s.get("description_before") or s.get("sketch_note") or "")
    va = EW.vocabulary(s.get("description_after") or "")
    vc = EW.vocabulary("\n".join(t.get("text") or "" for t in users))
    return {"internal_before": b.get("total_internal"), "internal_after": a.get("total_internal"),
            "gain": _gain(b.get("total_internal"), a.get("total_internal")),
            "density_before": b.get("density"), "density_after": a.get("density"), "internal_in_chat": int(sum(chat)),
            "semantic": {"before": sem(b), "after": sem(a), "gain": _gain(sem(b), sem(a)),
                         "in_chat": int(sum(sem(t["details"]) or 0 for t in users if t.get("details")))},
            "emotional": {"details_before": emo(b), "details_after": emo(a), "details_gain": _gain(emo(b), emo(a)),
                          "vocabulary_before": vb, "vocabulary_after": va, "vocabulary_in_chat": vc,
                          "distinct_gain": _gain(vb["distinct"], va["distinct"]) if s.get("description_after") else None,
                          "specific_gain": _gain(vb["specific"], va["specific"]) if s.get("description_after") else None,
                          **EW.own_and_adopted(s)}}


def feeling_recall(s: dict, ep: dict | None) -> dict:
    rated = (ep or {}).get("emotion_momentary") or {}
    out = {"valence_recalled": s.get("valence_before"), "valence_rated_while_watching": rated.get("valence")}
    if out["valence_recalled"] is not None and rated.get("valence") is not None:
        out["valence_error"] = _r(abs(out["valence_recalled"] - rated["valence"]))
    sk = [y for _, y in (s.get("sketch_before") or []) if y is not None]
    if sk and rated.get("arousal") is not None:
        drawn = 1 + 4 * float(np.mean(sk))  # the sketch is 0 calm to 1 very intense
        out.update({"intensity_drawn_1_5": _r(drawn), "arousal_rated_while_watching": rated["arousal"], "arousal_error": _r(abs(drawn - rated["arousal"]))})
        if s.get("sketch_scale") == "arousal":
            out["first_line"] = "calm to excited"
    vl = [y for _, y in (s.get("sketch_valence_before") or []) if y is not None]
    if vl and rated.get("valence") is not None:  # the second line, 0 unpleasant to 1 pleasant
        drawn = 1 + 4 * float(np.mean(vl))
        out.update({"valence_line_drawn_1_5": _r(drawn), "valence_line_error": _r(abs(drawn - rated["valence"]))})
    return out


def their_words(s: dict) -> list[str]:
    return [x for x in [s.get("sketch_note"), *[t["text"] for t in s.get("turns", []) if t.get("role") == "user" and not t.get("ready_signal")],
                        s.get("description_after")] if x and x.strip()]


def film_recall(s: dict, ep: dict | None, use_llm: bool = True) -> dict:
    card = (ep or {}).get("film_scene")
    words = their_words(s)
    if not ep or not words:
        return {"checked": False, "why": "no event or none of their own words"}
    if not card and not ep.get("summary"):
        return {"checked": False, "why": "nothing known about the film at this point"}
    if not use_llm:
        return {"checked": False, "why": "--no-llm"}
    user = json.dumps({"film_card": {"film": (ep.get("film") or {}).get("title"), "summary": ep.get("summary"), "scene": card},
                       "their_words": words}, ensure_ascii=False)
    ans, _ = AI.ask_json(C.LLM_MODEL, FILM_RECALL_PROMPT, user, FILM_RECALL_SCHEMA, "film_recall", effort="low")
    d = ans.get("details", [])
    n = {k: sum(x["verdict"] == k for x in d) for k in ("correct", "wrong", "unknown")}
    return {"checked": True, "model": C.LLM_MODEL, **n, "details": d,
            "accuracy": _r(n["correct"] / (n["correct"] + n["wrong"])) if n["correct"] + n["wrong"] else None}


def agent_eval(s: dict, day: Day | None, profile: dict) -> dict:
    pick = s.get("pick") or {}
    plan = [x["episode_id"] for x in pick.get("plan") or []]
    rule = [pick["rule_pick"], *[x for x in pick.get("alternatives", []) if x != pick.get("rule_pick")]] if pick.get("rule_pick") else []
    offered = set(plan) | set(rule)  # the moments the run offered (films not yet reflected on, from any upload)
    chrono = [e["id"] for e in sorted(day.events, key=lambda e: e["start"]) if not offered or e["id"] in offered] if day else []
    topics = T.avoid_topics(T.Ctx(day=day, pid=s.get("pid", ""), date=s.get("date", ""), profile=profile)) if day else []
    chosen = [x for x in (plan or [pick.get("episode_id")]) if x]
    violations = [x for x in chosen if day and day.event(x) and T.touches_avoided(day.event(x), topics)]
    if s.get("episode_id") and day and day.event(s["episode_id"]) and T.touches_avoided(day.event(s["episode_id"]), topics) and s["episode_id"] not in violations:
        violations.append(s["episode_id"])
    agent_turns = [t for t in s.get("turns", []) if t.get("role") == "agent"]
    tools: dict[str, int] = {}
    for st in pick.get("steps", []):
        tools[st["tool"]] = tools.get(st["tool"], 0) + 1
    for t in agent_turns:
        for c in t.get("tool_calls", []):
            tools[c["name"]] = tools.get(c["name"], 0) + 1
    checks = [t["check"]["passed"] for t in agent_turns if t.get("check")]
    lat = [t["latency_ms"] for t in agent_turns if t.get("latency_ms")]
    return {
        "pick_by": pick.get("agent") or ("rule" if pick.get("by") == "rule" else "classic"), "pick_source": pick.get("plan_source"),
        "single_error": pick.get("single_error"), "chosen": pick.get("episode_id"), "rule_pick": pick.get("rule_pick"),
        "chosen_rule_rank": (rule.index(pick["episode_id"]) + 1) if pick.get("episode_id") in rule else None,
        "chosen_chrono_index": (chrono.index(pick["episode_id"]) + 1) if pick.get("episode_id") in chrono else None,
        "user_override": s.get("user_override"),
        "plan": plan, "plan_vs_rule_spearman": _rank_corr(plan, rule), "plan_vs_chronological_spearman": _rank_corr(plan, chrono),
        "avoided_topic_violations": violations,
        "tools_used": tools,
        "replies": {"single": sum(t.get("agent") == "single" for t in agent_turns), "classic": sum(t.get("agent") != "single" for t in agent_turns),
                    "fallbacks": [t["single_error"] for t in agent_turns if t.get("single_error")],
                    "turn_check_pass_rate": _r(np.mean(checks)) if checks else None,
                    "regenerated": sum(len(t.get("regenerated") or []) for t in agent_turns),
                    "latency_ms_median": int(np.median(lat)) if lat else None, "latency_ms_max": max(lat) if lat else None},
        "insight": s.get("insight"),
    }


def score_session(s: dict, use_llm: bool = True) -> dict | None:
    """Scores for one saved session of a pilot day (None for other datasets or unfinished picks)."""
    pid, date = s.get("pid"), s.get("date")
    try:
        day = Day.load_all(pid)  # the moment may be from any upload
    except (FileNotFoundError, TypeError):
        return None
    ep = day.event(s.get("episode_id") or "")
    return {"session_id": s.get("session_id"), "pid": pid, "date": date, "episode_id": s.get("episode_id"),
            "completed": bool(s.get("completed")), "ended": s.get("ended_reason"), "trust_before": s.get("trust_choice"),
            "trust_after": s.get("trust_choice_after"), "condition": s.get("review_mode") or "agent",
            "recall_ratings": s.get("recall_ratings") or {},
            "drawing_vs_body": drawing_vs_body(s), "drawing_vs_estimate": drawing_vs_estimate(s), "granularity": granularity(s), "feeling_recall": feeling_recall(s, ep),
            "film_recall": film_recall(s, ep, use_llm), "agent": agent_eval(s, day, load_profile(pid))}


def summary(scores: list[dict]) -> dict:
    """Means by which agent picked (single, classic, rule), for the comparison."""
    out = {}
    for who in sorted({x["agent"]["pick_by"] for x in scores}):
        g = [x for x in scores if x["agent"]["pick_by"] == who]
        m = lambda f: _r(np.mean(v)) if (v := [y for y in map(f, g) if y is not None]) else None  # noqa: E731
        out[who] = {"sessions": len(g), "completed": sum(x["completed"] for x in g),
                    "detail_gain": m(lambda x: x["granularity"]["gain"]),
                    "semantic_detail_gain": m(lambda x: x["granularity"]["semantic"]["gain"]),
                    "emotion_detail_gain": m(lambda x: x["granularity"]["emotional"]["details_gain"]),
                    "emotion_words_specific_gain": m(lambda x: x["granularity"]["emotional"]["specific_gain"]),
                    "emotion_words_adopted": m(lambda x: x["granularity"]["emotional"]["adopted"]),
                    "accuracy_change_overall": m(lambda x: (x["drawing_vs_body"]["change"] or {}).get("overall")),
                    "valence_error": m(lambda x: x["feeling_recall"].get("valence_error")),
                    "toward_estimate_arousal": m(lambda x: ((x.get("drawing_vs_estimate") or {}).get("arousal") or {}).get("change")),
                    "toward_estimate_valence": m(lambda x: ((x.get("drawing_vs_estimate") or {}).get("valence") or {}).get("change")),
                    "film_recall_accuracy": m(lambda x: x["film_recall"].get("accuracy")),
                    "avoided_topic_violations": sum(len(x["agent"]["avoided_topic_violations"]) for x in g),
                    "user_override_rate": m(lambda x: None if x["agent"]["user_override"] is None else float(x["agent"]["user_override"])),
                    "plan_vs_rule_spearman": m(lambda x: x["agent"]["plan_vs_rule_spearman"]),
                    "plan_vs_chronological_spearman": m(lambda x: x["agent"]["plan_vs_chronological_spearman"]),
                    "reply_fallbacks": sum(len(x["agent"]["replies"]["fallbacks"]) for x in g)}
    return out


def ratings_by_condition(scores: list[dict]) -> dict:
    """Mean answers (1 to 7) to "did the reflection help you recall more accurately / what happened in more detail
    (granular: semantic) / how you felt in more specific words (emotional: emotional vocabulary)", per A/B condition and
    phase (after the reveal, the chat or look back, the second recall). Sessions from before the split have no emotional."""
    out = {}
    for cond in sorted({x["condition"] for x in scores}):
        g = [x["recall_ratings"] for x in scores if x["condition"] == cond]
        out[cond] = {ph: {q: (_r(np.mean(v)) if (v := [r[ph][q] for r in g if (r.get(ph) or {}).get(q) is not None]) else None) for q in ("accurate", "granular", "emotional")}
                     | {"n": sum(1 for r in g if r.get(ph))} for ph in ("reveal", "chat", "revise")}
    return out


def score_all(sessions_dir: Path, out_dir: Path = SCORES, use_llm: bool = True) -> dict:
    scores = []
    for f in sorted(Path(sessions_dir).glob("*.json")):
        try:
            s = json.loads(f.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        got = score_session(s, use_llm)
        if got:
            scores.append(got)
            out_dir.mkdir(parents=True, exist_ok=True)
            (out_dir / f"{got['session_id']}.json").write_text(json.dumps(got, indent=1, ensure_ascii=False), encoding="utf-8")
    summ = {"sessions": len(scores), "by_pick": summary(scores), "recall_ratings_by_condition": ratings_by_condition(scores)}
    if scores:
        (out_dir / "summary.json").write_text(json.dumps(summ, indent=1, ensure_ascii=False), encoding="utf-8")
    return summ
