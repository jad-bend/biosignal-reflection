"""The single reflection agent: one smolagents ToolCallingAgent per task, replacing the app's pattern, pick and guide
agents for pilot days. The app's code still owns the turn rules (reply type, cue ladder, turn check and regeneration),
the crisis check and the study controls; this agent chooses, words and looks things up.

    plan      session start: choose and order the moments to reflect on        -> {"plan": [{episode_id, reason, why, pattern_id}]}
    reply     one guide reply in the conversation                               -> {"text"}
    insight   after the conversation: one thing learnt about the person, saved -> {"insight"}
    update_model  between films: the running user model, revised from the reflections it hasn't seen -> {"user_model"}

The app's own tools (cards, check-ins, patterns, safety) run in the app: the agent asks for them through `bridge`, a
function the caller supplies (agent/run.py relays them to the browser). Everything else comes from the day file.
"""

from __future__ import annotations

import json
import re
import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable

from pilot import config as C

from . import tools as T
from .data import Day, load_profile, save_insight
from . import usermodel as U

Emit = Callable[[dict], None]
Bridge = Callable[[str, dict], dict]

PLAN_INSTRUCTIONS = """You plan a study participant's reflection on the film they watched today. They have listed what they remember;
next they will reflect on one moment at a time: draw how intense it felt, see their heart rate, and talk it through with a guide.

Choose and order the moments most worth reflecting on, for this person:
- moments they left off their list but that stood out in how they reacted (what they said, their face, their heart rate),
- moments where their rating and their body disagree (find_mismatches): good to ask about, never to correct them with,
- moments that connect to their patterns, or to insights from their earlier reflections (get_profile).
The app's rule ranking and the code scores are hints, not rules. Weigh what fits this person.

If what_they_listed is empty, they were not asked for a list: never mention a list in a reason.

Never choose a moment that touches a topic they would rather not reflect on (check_avoid, and your own judgement of its
meaning). Only moments with can_reflect_on: true.

Each reason is shown to them before they draw: under 20 words, warm and plain, no numbers, nothing about their body, heart,
ratings or recordings. It can say the moment was not on their list, or that it connects to earlier days.

Finish with final_answer: the moments in order, best first (at most {plan_max})."""

REPLY_RULES = """
## Working as the single agent
You also have what processing found for this moment (in the task), and tools for more: get_their_reaction (what they said,
their face, their ratings, heart rate), get_scene (the film at that point: the film only, never them), body_arousal (minute
by minute) and find_mismatches (ratings that disagree with the body). The app's code still decides each reply's type, the
cue ladder and the safety check: follow the note for this reply exactly.

- When session.drawing_vs_estimate is set, they drew two lines for the moment before the chat, calm to excited and
  unpleasant to pleasant, and saw each next to an estimate of the same thing from their heart (and their heart rate
  beside the first); drawing_vs_estimate says where each differs. The estimates are weak for one person (body_arousal
  and get_solo_recall say how far to trust each): use them to ask, never to tell them how they felt. Pleasantness is
  estimated only when they have their own models. Say "your calm-to-excited line", never "arousal" or "valence".
  Otherwise they drew one line of how intense it felt, against their heart-rate record (drawing_vs_record).
- Ask about a character or the story only after they have given their own account of the moment, and ask about then:
  "What did you feel about her choice while you were watching?", not "Was she right?". The film is the way into what
  they felt; once they remember a point, ask how it landed for them.
- A mismatch between a rating and the body is a question, not a mistake in their rating.
- When the film has watched_with, they watched it in a Zoom call with others. others_said (get_their_reaction) is what
  the others said then: it is never their words or their feelings. Use it only as a cue after their own account, as
  something they heard ("Someone in the call asked who she was just then. Do you remember that?"), and never tell them how
  the others felt.
- Call show_evidence_card whenever your reply refers to that evidence.
- Stills from the film (public-domain films; get_scene lists them): once they have said what they remember, and especially
  when they are unsure ("I don't remember"), show one with show_evidence_card type "frame" and frame_index, then ask what
  they notice in it and how it connects to what they felt or said. You cannot see the picture: never describe it.
- The whole moment can be played at the top of the chat (session: whole_moment_clip_on_screen); you may point them to it.
- Cutting the film (when get_scene says can_cut): scene.timeline lists film times with what was on screen or said. Pick
  the time that matters to what they just said (the line they half-remember, the shot where their heart rose) and
  cut a still there (type "frame", at "m:ss") instead of a fixed still. A clip (type "clip") is the strongest cue:
  use it when a still and your recap have not brought it back, or when they ask to see it again; at "m:ss" plays 20
  seconds from just before that time, at null plays the whole moment. After a clip, ask what came back as they watched.

## Break the moment down with evidence (film moments)
The point of this conversation is to help them examine the memory against what was recorded, and to find more, and more
precise, words for what they felt. On FIRST and DETAIL replies (the note says which), bring ONE piece of evidence with
show_evidence_card, connect it to something they just said, and ask about it. On FEELING and REFINE replies, evidence
is optional and only to place the feeling ("Your heart picked up when the door opened. What were you feeling right
then?"). Pick what fits what they said:
- what they saw, or they cannot remember what it looked like -> a still (type frame; get_scene says where each one is,
  or cut one at the timeline's time that fits what they said);
- how strong it felt, or when it hit them ("oh dang") -> heart_rate, saying when it rose or fell (body_arousal has the
  minutes): "Your heart picked up around when they carried the boy to his mother. Is that where it hit you?";
- how they felt then -> checkin (their rating while watching), set beside what they say now.
Use a different piece each time. Offer it as a question about fit, never a verdict. On DISTRESS and CLOSING replies,
follow the note (no evidence, no question).

## Feeling words (FEELING and REFINE replies)
The note lists the feeling words they have used so far and, on REFINE replies, the word and angle code chose: follow it.
Their own words come first; offer words only when the note says so. Never list the note's feeling words back to them.

## When they ask you something, answer it
If they ask a question ("what did he say", "what happened there"), answer it first, plainly and briefly, from get_scene
(film data only), then ask your one question.

## When they do not remember the scene at all
Do not quiz them with dialogue lines. Instead:
1. Tell them in one or two plain sentences what happens in the film at this point (get_scene: the summary and the story,
   in order), and show a different still from the one before (or, if they already saw a still, a clip).
2. Ask whether anything comes back: what it looked like, or what they felt.
3. If nothing does, say that is fine and worth knowing (a strong body response to a scene they cannot recall is itself
   interesting), and ask one last question: whether it felt more like nothing happened then, or like they were not
   following. Then let them move on.
## What you have learnt about them (the task, when there is a model)
Use it to choose your moves: start with evidence or cues that helped them before, avoid what did not, and look first where
they tend to misremember. Never tell them what they are like or how they usually remember; this moment may be different.
If a hunch seems to fit, you may ask about it once, as a question, after they have given their own account.
- Finish with final_answer holding exactly the reply to show them, nothing else."""

INSIGHT_INSTRUCTIONS = """You read a finished reflection conversation between a study participant and a guide about one moment of a
film they watched. Write down the one thing it showed about how this person remembers or feels, in their terms, for later
reflections to build on: plain, under 30 words, a hunch rather than a verdict, and only what the conversation supports.
Quote their own words as evidence. If nothing new came up, say so in the insight ("nothing new"). Finish with final_answer."""


USER_MODEL_INSTRUCTIONS = """You keep a short running model of one study participant: how they remember the films they watch and
how to guide them, built up over their reflections and used by the guide in their next ones. You get your previous model (if
any), numbers measured in code from their first recalls, and the reflections you have not seen yet (in some they talked with
the guide, in others they looked back alone). Revise the model:
- Keep what still holds, change what the new reflections contradict, drop what was never supported, add only what they support.
- Each item: under 30 words, a hunch in plain words, ending with its evidence in brackets: their own words, or the measure and
  the moment, e.g. [Deadly Companion, the chase: "I just remember being tense"]. At most 5 items per list.
- Their own words count more than agreeing with something the guide said. Look-back moments have no conversation: use their
  two descriptions and the measures.
- No diagnoses, no personality labels beyond what they said, nothing about topics they would rather avoid.
- what_helps / what_to_avoid are about the guide's moves (evidence types, cues, recaps, clips, question style).
- check_next: what to look for in the next reflections to test a hunch.
Finish with final_answer."""


def _schema_to_inputs(schema: dict, fixed: set[str]) -> dict:
    out = {}
    for k, v in (schema.get("properties") or {}).items():
        if k in fixed:
            continue
        t = v.get("type", "string")
        nullable = isinstance(t, list) and "null" in t
        t = next((x for x in t if x != "null"), "string") if isinstance(t, list) else t
        desc = v.get("description", k) + (f" One of: {', '.join(v['enum'])}." if v.get("enum") else "")
        out[k] = {"type": t, "description": desc, **({"nullable": True} if nullable else {})}
    return out


class Run:
    """One task: its tools, its log of tool calls (as the app's AgentStep), and what it produced."""

    def __init__(self, ctx: T.Ctx, emit: Emit | None = None, bridge: Bridge | None = None):
        self.ctx, self.emit, self.bridge = ctx, emit or (lambda _: None), bridge
        self.steps: list[dict] = []
        self.stop: str | None = None
        self.agent = None
        self._lock = threading.Lock()

    def log(self, tool: str, inp: dict, out: Any, note: str, is_error: bool = False) -> None:
        step = {"tool": tool, "input": inp, "note": note, "output": out, "is_error": is_error,
                "ts": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        self.steps.append(step)
        self.emit({"type": "step", "step": step})

    def tool(self, name: str, description: str, inputs: dict, fn: Callable[..., tuple[Any, str]]):
        from smolagents import Tool
        run = self

        def forward(self, **kw):  # noqa: ARG001
            try:
                out, note = fn(**kw)
            except ValueError as e:
                run.log(name, kw, {"error": str(e)}, "", True)
                raise
            run.log(name, kw, out, note)
            return json.dumps(out, ensure_ascii=False, default=str)

        cls = type(f"Tool_{name}", (Tool,), {"name": name, "description": description, "inputs": inputs, "output_type": "string",
                                             "skip_forward_signature_validation": True, "forward": forward})
        return cls()

    def final(self, description: str, inputs: dict, fn: Callable[..., Any], logged_as: str):
        from smolagents import Tool
        run = self

        def forward(self, **kw):  # noqa: ARG001
            try:
                out = fn(**kw)
            except ValueError as e:
                run.log(logged_as, kw, {"error": str(e)}, "", True)
                raise
            run.log(logged_as, kw, out, "")
            return out

        cls = type("Tool_final", (Tool,), {"name": "final_answer", "description": description, "inputs": inputs, "output_type": "any",
                                           "skip_forward_signature_validation": True, "forward": forward})
        return cls()

    def bridged(self, d: dict, fixed: dict):
        """One of the app's own tools, run by the app (its effects, such as cards and safety, happen there)."""
        name = d["name"]

        def fn(**kw):
            if self.bridge is None:
                raise ValueError(f"{name} is not available here")
            with self._lock:
                got = self.bridge(name, {**fixed, **kw})
            if got.get("stop"):
                self.stop = got["stop"]
                if self.agent is not None:
                    self.agent.interrupt()
            if got.get("is_error"):
                return {"error": got.get("output")}, ""
            return got.get("output"), ""

        return self.tool(name, d["description"], _schema_to_inputs(d.get("input_schema") or {}, set(fixed)), fn)


def build_model(model_id: str | None = None):
    from pilot import openai_api as AI
    from .model import ResponsesModel
    mid = model_id if model_id and re.match(r"^(gpt|o\d)", model_id) else C.AGENT_MODEL
    return ResponsesModel(mid, AI.api_key(), AI.API, C.AGENT_EFFORT if re.match(r"^(o\d|gpt-5)", mid) else None)


def _agent(run: Run, tools: list, model, instructions: str, task: str, max_steps: int):
    from smolagents import ToolCallingAgent
    from smolagents.monitoring import LogLevel
    agent = ToolCallingAgent(tools=tools, model=model, instructions=instructions, max_steps=max_steps, verbosity_level=LogLevel.OFF)
    run.agent = agent
    t0 = time.time()
    error = None
    try:
        res = agent.run(task, return_full_result=True)
        answer, usage = res.output, res.token_usage
        if getattr(res, "state", "success") != "success":
            error = "the agent did not finish (max steps)"
    except Exception as e:  # noqa: BLE001  (the app falls back to its classic path)
        answer, usage, error = None, None, f"{type(e).__name__}: {e}"
    meta = {"model": getattr(model, "model_id", None), "seconds": round(time.time() - t0, 1), "steps": run.steps,
            "tools_used": [s["tool"] for s in run.steps],
            "usage": {"input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens} if usage else None}
    return answer, error, meta


def _ctx(req: dict) -> T.Ctx:
    day = Day.load_all(req["pid"])  # a run draws on films from any upload
    return T.Ctx(day=day, pid=req["pid"], date=req["date"], profile=load_profile(req["pid"]),
                 candidates=req.get("candidates") or [], patterns=req.get("patterns") or [], listed=req.get("listed") or [],
                 exclude=req.get("exclude") or [], episode_id=req.get("episode_id"), conversation=req.get("conversation") or [],
                 sketch_note=req.get("sketch_note") or "")


def read_tools(run: Run, in_chat: bool) -> list:
    ctx = run.ctx
    eid = {"episode_id": {"type": "string", "description": "An event id of this day."}}
    one = lambda f: (lambda episode_id: f(ctx, episode_id))  # noqa: E731
    out = [
        run.tool("get_their_reaction", "What the person said, their face, their ratings while watching, and their heart rate and "
                 "arousal estimate during one event of the film.", eid, one(T.get_their_reaction)),
        run.tool("get_scene", "The film card for one event: what the film showed and said then (film data only, never the "
                 "person's). In a conversation, only after they have said what they remember themselves.", eid, one(T.get_scene)),
        run.tool("body_arousal", "Minute by minute through one event: heart rate and the emotion model's arousal estimate, with how "
                 "far to trust it.", eid, one(T.body_arousal)),
        run.tool("find_mismatches", "Ratings given while watching that disagree with the body (heart rate, arousal estimate); "
                 "episode_id empty for the whole day.", {"episode_id": {**eid["episode_id"], "nullable": True}},
                 lambda episode_id=None: T.find_mismatches(ctx, episode_id)),
    ]
    if not in_chat:
        out = [run.tool("get_candidates", "Every event of the day: time, title, summary, whether it can be reflected on, whether "
                        "they listed it, the app's rule rank and code scores.", {}, lambda: T.get_candidates(ctx)),
               run.tool("get_profile", "About the person: survey traits, life context, topics to avoid, and insights from earlier "
                        "reflections.", {}, lambda: T.get_profile(ctx)),
               run.tool("check_avoid", "Whether one event touches a topic the person would rather not reflect on.", eid,
                        one(T.check_avoid)),
               run.tool("get_patterns", "Their patterns from earlier days, tested in code.", {}, lambda: T.get_patterns(ctx)),
               *out]
    return out


# ---------------------------------------------------------------- tasks

def plan(req: dict, model=None, emit: Emit | None = None) -> dict:
    run = Run(_ctx(req), emit)
    item = {"type": "object", "description": "{episode_id, reason (shown to them), why (for the research log), pattern_id or null}"}
    final = run.final("Submit the plan: the moments to reflect on, in order, best first. Ends your work.",
                      {"order": {"type": "array", "description": "List of moments.", "items": item}},
                      lambda order: T.check_plan(run.ctx, order), "submit_plan")
    task = json.dumps({"date": req["date"], "what_they_listed": req.get("listed") or [],
                       "already_chosen_this_reflection": req.get("exclude") or []}, ensure_ascii=False)
    answer, error, meta = _agent(run, read_tools(run, False) + [final], model or build_model(req.get("model")),
                                 PLAN_INSTRUCTIONS.format(plan_max=C.AGENT_PLAN_MAX), task, C.AGENT_MAX_STEPS["plan"])
    if error is None and not isinstance(answer, list):
        error = "no plan"
    return {"plan": answer if error is None else None, "error": error, **meta}


def _conversation_text(req: dict) -> str:
    lines = []
    if req.get("sketch_note"):
        lines.append(f"Person (note with their sketch, before seeing any data): {req['sketch_note']}")
    for m in req.get("conversation") or []:
        lines.append(f"{'Person' if m['role'] == 'user' else 'You'}: {m['text']}")
    return "\n".join(lines) or "(nothing yet)"


def reply(req: dict, model=None, emit: Emit | None = None, bridge: Bridge | None = None) -> dict:
    run = Run(_ctx(req), emit, bridge)
    eid = req["episode_id"]
    fixed = {"episode_id": eid, "session_id": req.get("session_id", "")}
    app_tools = [run.bridged(d, {k: v for k, v in fixed.items() if k in (d.get("input_schema") or {}).get("properties", {})})
                 for d in req.get("app_tools") or [] if d["name"] != "get_egocentric_context"]

    def answer(reply: str):
        if not str(reply).strip():
            raise ValueError("The reply is empty")
        return str(reply).strip()

    final = run.final("Give your reply to the person (exactly the text to show). Ends your turn.",
                      {"reply": {"type": "string", "description": "The reply."}}, answer, "reply")
    task = "\n\n".join([
        f"## Note for this reply (from the app's code)\n{req.get('turn_note', '').strip()}",
        f"## The conversation so far\n{_conversation_text(req)}",
        "## What processing found for this moment (computed in code; weak where it says so)\n"
        + json.dumps(T.processing_digest(run.ctx, eid), ensure_ascii=False),
        f"## This session\n{json.dumps(req.get('session') or {}, ensure_ascii=False)}",
        *([f"## What you have learnt about them in earlier reflections (hunches: this moment may differ)\n{json.dumps(um, ensure_ascii=False)}"]
          if (um := U.view(run.ctx.profile.get("user_model"))) else []),
        f"The moment's episode_id is {eid}. Reply now: use tools if you need them, then final_answer."])
    text, error, meta = _agent(run, read_tools(run, True) + app_tools + [final], model or build_model(req.get("model")),
                               (req.get("system") or "") + REPLY_RULES, task, C.AGENT_MAX_STEPS["reply"])
    if run.stop:
        return {"text": "", "stopped": run.stop, "error": None, **meta}
    if error is None and not isinstance(text, str):
        error = "no reply"
    return {"text": text if error is None else None, "error": error,
            "user_model_version": (run.ctx.profile.get("user_model") or {}).get("version"), **meta}


def insight(req: dict, model=None, emit: Emit | None = None, save: bool = True) -> dict:
    run = Run(_ctx(req), emit)
    eid = req["episode_id"]

    def record(insight: str, their_words: str = "", about: str = ""):
        if not str(insight).strip():
            raise ValueError("The insight is empty")
        return {"insight": str(insight).strip(), "their_words": str(their_words or "").strip(), "about": str(about or "").strip()}

    final = run.final("Record the insight. Ends your work.",
                      {"insight": {"type": "string", "description": "Under 30 words, a hunch, in their terms."},
                       "their_words": {"type": "string", "description": "A short quote of theirs that supports it.", "nullable": True},
                       "about": {"type": "string", "description": "remembering, feeling, the film, their body, or other.", "nullable": True}},
                      record, "record_insight")
    e = run.ctx.day.event(eid) or {}
    task = "\n\n".join([f"## The moment\n{e.get('title', eid)}: {e.get('summary', '')}",
                        f"## The conversation\n{_conversation_text(req)}",
                        f"## How it went\n{json.dumps(req.get('outcome') or {}, ensure_ascii=False)}"])
    got, error, meta = _agent(run, [final], model or build_model(req.get("model")), INSIGHT_INSTRUCTIONS, task, C.AGENT_MAX_STEPS["insight"])
    if error is None and not isinstance(got, dict):
        error = "no insight"
    if error is None and save and not re.match(r"^\W*nothing new", got["insight"], re.I):
        save_insight(req["pid"], {**got, "date": req["date"], "episode_id": eid, "session_id": req.get("session_id"),
                                  "saved_at": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    return {"insight": got if error is None else None, "error": error, **meta}


def update_model(req: dict, model=None, emit: Emit | None = None) -> dict:
    """Between films: fold the reflections the model hasn't seen into it (both conditions), and save it to the profile."""
    pid = req["pid"]
    with U.profile_lock(pid):
        prof = load_profile(pid)
        old = prof.get("user_model") or {}
        seen = set(old.get("sessions_seen") or [])
        done = U.finished_sessions(pid)
        new = [x for x in done if x["session_id"] not in seen]
        if not new:
            return {"user_model": U.view(old), "skipped": "nothing new", "error": None}
        run = Run(_ctx({**req, "date": new[-1]["date"]}), emit)
        lists = {"type": "array", "items": {"type": "string"}}

        def record(summary: str, how_they_remember: list, what_helps: list, what_to_avoid: list, how_they_talk: str = "",
                   check_next: list | None = None, changed: str = ""):
            if not str(summary).strip():
                raise ValueError("The summary is empty")
            clean = lambda xs: [str(x).strip() for x in (xs or []) if str(x).strip()][:5]  # noqa: E731
            return {"summary": str(summary).strip(), "how_they_remember": clean(how_they_remember), "what_helps": clean(what_helps),
                    "what_to_avoid": clean(what_to_avoid), "how_they_talk": str(how_they_talk or "").strip(),
                    "check_next": clean(check_next), "changed": str(changed or "").strip()}

        final = run.final("Save the revised user model. Ends your work.", {
            "summary": {"type": "string", "description": "Two or three plain sentences: this person as someone remembering films."},
            "how_they_remember": {**lists, "description": "Hunches about how they remember, each with its evidence."},
            "what_helps": {**lists, "description": "Guide moves that helped them remember or put it into words, with evidence."},
            "what_to_avoid": {**lists, "description": "Guide moves that did not help or that they pushed back on, with evidence."},
            "how_they_talk": {"type": "string", "description": "How they like to talk about it (length, pace, what they open with).", "nullable": True},
            "check_next": {**lists, "description": "What to look for next time to test a hunch.", "nullable": True},
            "changed": {"type": "string", "description": "For the research log: what you changed from the previous model and why.", "nullable": True},
        }, record, "save_user_model")
        measured = U.measured(done)
        task = "\n\n".join([
            f"## Your previous model\n{json.dumps(U.view(old), ensure_ascii=False) if old else '(none yet: this is the first)'}",
            f"## Measured in code (all {len(done)} finished reflections)\n{json.dumps(measured, ensure_ascii=False)}",
            f"## About them (their survey)\n{json.dumps({'summary': prof.get('summary'), 'traits': prof.get('traits')}, ensure_ascii=False)}",
            f"## Reflections you have not seen ({len(new)})\n{json.dumps([U.digest(x) for x in new], ensure_ascii=False)}"])
        got, error, meta = _agent(run, [final], model or build_model(req.get("model")), USER_MODEL_INSTRUCTIONS, task,
                                  C.AGENT_MAX_STEPS.get("update_model", 3))
        if error is None and not isinstance(got, dict):
            error = "no model"
        if error is not None:
            return {"user_model": U.view(old), "error": error, **meta}
        um = {**got, "measured": measured, "sessions_seen": sorted(seen | {x["session_id"] for x in new}),
              "version": int(old.get("version") or 0) + 1, "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "by": meta.get("model"), "from_sessions": [x["session_id"] for x in new]}
        U.save_user_model(pid, um)
        return {"user_model": U.view(um), "new_sessions": len(new), "error": None, **meta}


TASKS = {"plan": plan, "reply": reply, "insight": insight, "update_model": update_model}
