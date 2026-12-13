"""The single reflection agent (agent/): its tools, the plan/reply/insight tasks with a scripted model (nothing is sent),
the app protocol (agent/run.py), the scoring outside the agent, and the processing outputs it reads (pilot/reactions.py)."""

from __future__ import annotations

import io
import json

import pytest

from agent import run as R
from agent import score as SC
from agent import single as S
from agent import tools as T
from agent.data import Day, load_profile
from agent.fake import ScriptedModel, text_of
from pilot import config as C
from pilot import openai_api as AI
from pilot import reactions as RX

T0 = 1_800_000_000  # a day's unix seconds
PID, DATE = "P07", "2026-12-12"


def _event(i: int, title: str, summary: str, said=(), ratings=(), scene=None) -> dict:
    s = T0 + i * 600
    e = {"id": f"{PID}-{DATE}-film1-e{i:02d}", "start": s, "end": s + 480, "title": f"{title} · The Harbour Light", "summary": summary,
         "level": "event", "parent": f"{PID}-{DATE}-film1", "film": {"title": "The Harbour Light", "year": 1934, "genres": ["Drama"],
                                                                    "characters": [{"name": "Mara", "actor": "A"}]},
         "reaction": {"said": [{"t": s + 30, "text": x} for x in said],
                      "ratings": [{"t": s + 60, "valence": v, "arousal": a, "source": "asked"} for v, a in ratings],
                      "heart_rate": {"mean": 70.0, "peak": 80.0 + i, "peak_t": s + 120, "day_median": 70.0, "z": 0.2 * i},
                      "arousal_estimate": {"arousal_mean": 3.0, "arousal_peak": 3.4, "peak_t": s + 300, "minutes": 8}}}
    if ratings:
        e["emotion_momentary"] = {"valence": ratings[0][0], "arousal": ratings[0][1]}
    if scene:
        e["film_scene"] = scene
    return e


@pytest.fixture
def day(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "EXPORT", tmp_path / "datasets" / "pilot")
    monkeypatch.setattr(C, "DATA", tmp_path)
    monkeypatch.setattr(SC, "SCORES", tmp_path / "scores")
    monkeypatch.setattr(AI, "FAKE", True)
    events = [_event(1, "The storm", "A storm hits the harbour; Mara waits for the boat.", said=["oh no"], ratings=[(2, 5)],
                     scene={"screen": ["waves over a pier"], "dialogue": ["Where is he?"], "source": "screen"}),
              _event(2, "The letter", "Mara reads a letter about her parents' divorce.", ratings=[(2, 2)]),
              _event(3, "The return", "The boat comes back at dawn and Mara runs to the pier.", said=["finally"])]
    events[0]["reaction"]["mismatches"] = [{"t": T0 + 660, "episode_id": events[0]["id"], "kind": "rated aroused, body calm",
                                           "rated": {"arousal": 5, "valence": 2}, "body": {"hr_z": -0.8}, "agree": 1, "source": "asked"}]
    doc = {"date": DATE, "participant_id": PID, "tz_offset_min": 0, "episodes": events,
           "signals": {"hr": {"samples": [[T0 + k * 10, 70 + (k % 7)] for k in range(250)]}},
           "emotion_est": {"samples": [[T0 + 600 + k * 60, 2.5 + 0.1 * k, 3.0] for k in range(25)]},
           "mismatches": events[0]["reaction"]["mismatches"]}
    (C.EXPORT / "days" / PID).mkdir(parents=True)
    (C.EXPORT / "days" / PID / f"{DATE}.json").write_text(json.dumps(doc), encoding="utf-8")
    (C.EXPORT / "profiles").mkdir(parents=True)
    (C.EXPORT / "profiles" / f"{PID}.json").write_text(json.dumps({"baseline": {"avoid_topics": ["my parents' divorce"]},
                                                                  "traits": {"openness": 5}}), encoding="utf-8")
    return [e["id"] for e in events]


def _cands(ids):
    return [{"id": i, "can_reflect_on": True, "rule_rank": k + 1, "rule_score": 0.5, "listed_by_them": k == 0, "pattern": None}
            for k, i in enumerate(ids)]


def test_tools_keep_the_film_card_to_the_film_and_hold_the_scene_until_their_own_account(day):
    ctx = T.Ctx(day=Day.load(PID, DATE), pid=PID, date=DATE, profile=load_profile(PID), candidates=_cands(day))
    cands, note = T.get_candidates(ctx)
    assert note and [e["id"] for e in cands["events"]] == day and cands["events"][0]["code_scores"]["mismatches"] == 1
    assert T.check_avoid(ctx, day[1])[0]["touches"] and not T.check_avoid(ctx, day[0])[0]["touches"]
    scene, _ = T.get_scene(ctx, day[0])
    assert scene["scene"]["dialogue"] == ["Where is he?"] and "said" not in json.dumps(scene)
    arousal, _ = T.body_arousal(ctx, day[0])
    assert arousal["minutes"] and arousal["estimate"]["how_far_to_trust"] == C.EMOTION_ACCURACY["arousal"]["plain"]
    assert T.find_mismatches(ctx, day[0])[0]["mismatches"][0]["kind"] == "rated aroused, body calm"
    assert T.find_mismatches(ctx, day[2])[0]["mismatches"] == []
    # in a conversation, the scene waits for their own account
    chat = T.Ctx(day=ctx.day, pid=PID, date=DATE, episode_id=day[0])
    assert T.get_scene(chat, day[0])[0]["available"] is False
    chat.conversation = [{"role": "user", "text": "I remember the waves and waiting"}]
    assert T.get_scene(chat, day[0])[0]["scene"]
    with pytest.raises(ValueError):
        T.get_their_reaction(ctx, "nope")


def test_the_plan_is_checked_in_code_body_talk_and_avoided_topics_are_sent_back(day):
    m = ScriptedModel([
        [("get_candidates", {})],
        [("final_answer", {"order": [{"episode_id": day[0], "reason": "Your heart raced here.", "why": "", "pattern_id": None}]})],
        [("final_answer", {"order": [{"episode_id": day[1], "reason": "A quiet moment worth a look.", "why": "", "pattern_id": None}]})],
        [("final_answer", {"order": [{"episode_id": day[2], "reason": "This one was not on your list.", "why": "missed", "pattern_id": None},
                                     {"episode_id": day[0], "reason": "The storm, again.", "why": "mismatch", "pattern_id": None}]})],
    ])
    got = S.plan({"pid": PID, "date": DATE, "candidates": _cands(day), "listed": ["the storm"]}, model=m)
    assert got["error"] is None and [x["episode_id"] for x in got["plan"]] == [day[2], day[0]]
    assert [s["tool"] for s in got["steps"]] == ["get_candidates", "submit_plan", "submit_plan", "submit_plan"]
    assert [s["is_error"] for s in got["steps"][1:]] == [True, True, False]
    assert "divorce" in json.dumps(got["steps"][2]["output"])
    assert got["steps"][0]["note"] and got["usage"]["input_tokens"] > 0


def test_a_reply_runs_the_apps_tools_through_the_bridge_and_ends_with_the_text(day):
    asked = []

    def bridge(name, inp):
        asked.append((name, inp))
        return {"output": {"shown": True, "type": inp.get("type")}, "is_error": False}

    app_tools = [{"name": "show_evidence_card", "description": "Show a card.", "input_schema": {"type": "object", "properties": {
        "type": {"type": "string", "enum": ["heart_rate", "checkin"]}, "episode_id": {"type": "string"}}, "required": ["type", "episode_id"]}}]
    m = ScriptedModel([
        [("get_scene", {"episode_id": day[0]}), ("show_evidence_card", {"type": "heart_rate"})],
        lambda msgs: [("final_answer", {"reply": "What did you make of Mara waiting, while you watched?"
                                        if "Where is he?" in text_of(msgs) else "Tell me more."})],
    ])
    req = {"pid": PID, "date": DATE, "episode_id": day[0], "session_id": "s1", "system": "Guide.", "turn_note": "Reply 2: open.",
           "sketch_note": "The storm scared me.", "conversation": [{"role": "agent", "text": "What do you remember?"},
                                                                   {"role": "user", "text": "The waves, and her waiting."}],
           "app_tools": app_tools}
    got = S.reply(req, model=m, bridge=bridge)
    assert got["error"] is None and got["text"] == "What did you make of Mara waiting, while you watched?"
    assert asked == [("show_evidence_card", {"episode_id": day[0], "type": "heart_rate"})]
    task = text_of(m.seen[0])
    assert "Reply 2: open." in task and "The storm scared me." in task and "arousal_estimate" in task  # model outputs by default
    assert "how_far_to_trust" in task


def test_a_safety_stop_from_the_app_ends_the_reply_at_once(day):
    app_tools = [{"name": "flag_safety_concern", "description": "Flag.", "input_schema": {"type": "object", "properties": {
        "reason": {"type": "string"}}, "required": ["reason"]}}]
    m = ScriptedModel([[("flag_safety_concern", {"reason": "crisis words"})], [("final_answer", {"reply": "should not be reached"})]])
    got = S.reply({"pid": PID, "date": DATE, "episode_id": day[0], "app_tools": app_tools, "conversation": []}, model=m,
                  bridge=lambda n, i: {"output": {"flagged": True}, "is_error": False, "stop": "safety"})
    assert got["stopped"] == "safety" and got["text"] == ""


def test_an_insight_is_saved_to_the_profile_unless_nothing_new_came_up(day):
    m = ScriptedModel([[("final_answer", {"insight": "Holds on to the waiting more than the storm.", "their_words": "her waiting", "about": "the film"})]])
    got = S.insight({"pid": PID, "date": DATE, "episode_id": day[0], "conversation": [{"role": "user", "text": "her waiting"}]}, model=m)
    assert got["insight"]["insight"].startswith("Holds on")
    prof = load_profile(PID)
    assert prof["insights"][0]["episode_id"] == day[0] and prof["baseline"]["avoid_topics"]  # the survey part is kept
    S.insight({"pid": PID, "date": DATE, "episode_id": day[0]}, model=ScriptedModel([[("final_answer", {"insight": "Nothing new."})]]))
    assert len(load_profile(PID)["insights"]) == 1


def test_the_app_protocol_streams_steps_relays_calls_and_ends_with_the_result(day, monkeypatch):
    m = ScriptedModel([[("show_evidence_card", {"type": "checkin"})], [("final_answer", {"reply": "Hello."})]])
    monkeypatch.setattr(S, "build_model", lambda model_id=None: m)
    req = {"pid": PID, "date": DATE, "episode_id": day[0], "app_tools": [{"name": "show_evidence_card", "description": "Card.", "input_schema": {
        "type": "object", "properties": {"type": {"type": "string"}, "episode_id": {"type": "string"}}}}], "conversation": []}
    stdin = io.StringIO(json.dumps(req) + "\n" + json.dumps({"id": 1, "output": {"shown": True}, "is_error": False}) + "\n")
    stdin.reconfigure = lambda **_: None
    out = io.StringIO()
    out.reconfigure = lambda **_: None
    monkeypatch.setattr("sys.stdin", stdin)
    monkeypatch.setattr("sys.stdout", out)
    assert R.main(["reply"]) == 0
    lines = [json.loads(x) for x in out.getvalue().splitlines()]
    assert [x["type"] for x in lines] == ["call", "step", "step", "result"]
    assert lines[0] == {"type": "call", "id": 1, "name": "show_evidence_card", "input": {"episode_id": day[0], "type": "checkin"}}
    assert lines[-1]["result"]["text"] == "Hello."
    assert R.main(["nope"]) == 2


def test_sessions_are_scored_outside_the_agent(day, tmp_path):
    sess = {"session_id": "s1", "pid": PID, "date": DATE, "episode_id": day[0], "completed": True, "sketch_note": "The storm and the pier.",
            "valence_before": 4, "sketch_before": [[0, 0.5], [60, 1.0]], "trust_choice": "between",
            "details_before": {"total_internal": 2, "density": 1.0}, "details_after": {"total_internal": 5, "density": 1.4},
            "accuracy_before": {"shape_r": 0.1, "peak": {"timing_error_min": 4}, "end_gap": 0.3, "intense_share": {"gap": 0.2}},
            "accuracy_change": {"overall": 0.2}, "user_override": False, "description_after": "Waves over the pier, then waiting.",
            "pick": {"agent": "single", "episode_id": day[0], "rule_pick": day[1], "alternatives": [day[0], day[2]], "plan_source": "new",
                     "plan": [{"episode_id": x} for x in (day[0], day[2])], "steps": [{"tool": "get_candidates"}]},
            "turns": [{"role": "agent", "agent": "single", "tool_calls": [{"name": "get_scene"}], "check": {"passed": True}, "latency_ms": 2000},
                      {"role": "user", "text": "I remember the waves.", "details": {"total_internal": 2}},
                      {"role": "agent", "agent": "classic", "single_error": "timeout", "tool_calls": [], "check": {"passed": False}, "latency_ms": 9000}]}
    other = {"session_id": "s2", "pid": "NOPE", "date": DATE}
    (tmp_path / "sessions").mkdir()
    for s in (sess, other):
        (tmp_path / "sessions" / f"{s['session_id']}.json").write_text(json.dumps(s), encoding="utf-8")
    summ = SC.score_all(tmp_path / "sessions", tmp_path / "scores")
    got = json.loads((tmp_path / "scores" / "s1.json").read_text(encoding="utf-8"))
    assert summ["sessions"] == 1 and summ["by_pick"]["single"]["detail_gain"] == 3
    assert got["feeling_recall"]["valence_error"] == 2 and got["feeling_recall"]["arousal_error"] == 1  # drawn 4 vs rated 5
    assert got["film_recall"]["checked"] and got["film_recall"]["correct"] == 1
    a = got["agent"]
    assert a["chosen_rule_rank"] == 2 and a["chosen_chrono_index"] == 1 and a["avoided_topic_violations"] == []
    assert a["tools_used"] == {"get_candidates": 1, "get_scene": 1}
    assert a["replies"] == {"single": 1, "classic": 1, "fallbacks": ["timeout"], "turn_check_pass_rate": 0.5, "regenerated": 0,
                            "latency_ms_median": 5500, "latency_ms_max": 9000}
    # a chosen moment that touches an avoided topic is counted
    sess["pick"]["episode_id"], sess["episode_id"], sess["pick"]["plan"] = day[1], day[1], [{"episode_id": day[1]}]
    assert SC.score_session(sess, use_llm=False)["agent"]["avoided_topic_violations"] == [day[1]]


def test_ratings_that_disagree_with_the_body_are_found_both_ways():
    hr = {"hr": {"samples": [[T0 + k * 10, 60.0 if k < 30 else 90.0 if k < 60 else 70.0] for k in range(120)]}}
    labs = [{"t": T0 + 150, "valence": 3, "arousal": 5, "source": "asked"},   # calm stretch, rated aroused
            {"t": T0 + 450, "valence": 3, "arousal": 1, "source": "mark"},    # high stretch, rated calm
            {"t": T0 + 450, "valence": 3, "arousal": 5, "source": "asked"},   # high stretch, rated aroused: fine
            {"t": T0 + 900, "valence": 3, "arousal": 3, "source": "asked"}]   # middle of the scale: never a mismatch
    got = RX.mismatches(labs, hr, None)
    assert [(x["t"], x["kind"]) for x in got] == [(T0 + 150, "rated aroused, body calm"), (T0 + 450, "rated calm, body aroused")]
    assert all(x["agree"] == 1 for x in got)


def test_the_agent_reads_every_upload_and_offers_only_the_films_the_app_offers(day):
    """A run draws on films from any upload: the agent merges the participant's processed days, and its candidates are the
    ones the app sent (films not yet reflected on)."""
    later = {"date": "2026-12-14", "participant_id": PID, "tz_offset_min": 0,
             "episodes": [_event(4, "The bridge", "A bridge in fog.", said=["wow"])],
             "signals": {"hr": {"samples": [[T0 + 86400 + k * 10, 80] for k in range(50)]}},
             "emotion_est": {"samples": [[T0 + 86400, 3.0, 3.0]]}, "mismatches": []}
    later["episodes"][0]["id"] = f"{PID}-2026-12-14-film1-e01"
    (C.EXPORT / "days" / PID / "2026-12-14.json").write_text(json.dumps(later), encoding="utf-8")
    merged = Day.load_all(PID)
    assert merged.event(day[0]) and merged.event(later["episodes"][0]["id"])
    hr = merged.doc["signals"]["hr"]["samples"]
    assert len(hr) == 300 and hr == sorted(hr) and len(merged.doc["emotion_est"]["samples"]) == 26
    ctx = T.Ctx(day=merged, pid=PID, date=DATE, candidates=_cands([later["episodes"][0]["id"]]))
    assert [e["id"] for e in T.get_candidates(ctx)[0]["events"]] == [later["episodes"][0]["id"]]
    with pytest.raises(FileNotFoundError):
        Day.load_all("../" + PID)


def test_semantic_and_emotional_granularity_are_scored_apart():
    """What happened (the detail score without its emotion and thought details) and how it felt (those details, and the
    emotion words in their own words) are separate measures; a word the guide used first counts as adopted."""
    s = {"sketch_note": "It was a good scene. I felt bad about the pier.",
         "details_before": {"total_internal": 4, "internal": {"event": 2, "time": 0, "place": 1, "perceptual": 0, "emotion_thought": 1}},
         "details_after": {"total_internal": 9, "internal": {"event": 3, "time": 1, "place": 1, "perceptual": 1, "emotion_thought": 3}},
         "description_after": "The waves hit the pier and I was uneasy, almost dread, then relieved when he got out. My heart was racing.",
         "turns": [{"role": "agent", "text": "Was it more like dread, or more like sadness?"},
                   {"role": "user", "text": "Dread, I think. Uneasy the whole time.", "details": {"total_internal": 2, "internal": {"emotion_thought": 2}}},
                   {"role": "user", "text": "Ready", "ready_signal": True}]}
    g = SC.granularity(s)
    assert g["gain"] == 5 and g["semantic"] == {"before": 3, "after": 6, "gain": 3, "in_chat": 0}
    e = g["emotional"]
    assert (e["details_before"], e["details_after"], e["details_gain"]) == (1, 3, 2)
    assert e["vocabulary_before"]["list"] == ["bad"] and e["vocabulary_before"]["specific"] == 0  # "a good scene" is not a feeling
    assert e["vocabulary_after"]["specific"] == 3 and e["vocabulary_after"]["families"] == ["fear", "relief"] and e["vocabulary_after"]["bodily"] == 1
    assert e["specific_gain"] == 3 and e["adopted_words"] == ["dread"] and e["own"] == 2  # uneasy and relieved were theirs
