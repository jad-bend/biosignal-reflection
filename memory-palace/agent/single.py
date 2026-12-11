"""The single reflection agent: one smolagents ToolCallingAgent per task, replacing the app's pattern, pick and guide
agents for pilot days. The app's code still owns the turn rules (reply type, cue ladder, turn check and regeneration),
the crisis check and the study controls; this agent chooses, words and looks things up.

    plan      session start: choose and order the moments to reflect on        -> {"plan": [{episode_id, reason, why, pattern_id}]}
    reply     one guide reply in the conversation                               -> {"text"}
    insight   after the conversation: one thing learnt about the person, saved -> {"insight"}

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

Emit = Callable[[dict], None]
Bridge = Callable[[str, dict], dict]

PLAN_INSTRUCTIONS = """You plan a study participant's reflection on the film they watched today. They have listed what they remember;
next they will reflect on one moment at a time: draw how intense it felt, see their heart rate, and talk it through with a guide.

Choose and order the moments most worth reflecting on, for this person:
- moments they left off their list but that stood out in how they reacted (what they said, their face, their heart rate),
- moments where their rating and their body disagree (find_mismatches): good to ask about, never to correct them with,
- moments that connect to their patterns, or to insights from their earlier reflections (get_profile).
The app's rule ranking and the code scores are hints, not rules. Weigh what fits this person.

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

- The arousal estimate is weak for one person. Use it to ask, never to tell them how they felt. Valence is not estimated.
- Ask about a character or the story only after they have given their own account of the moment, and ask about then:
  "What did you think of her choice while you were watching?", not "Was she right?".
- A mismatch between a rating and the body is a question, not a mistake in their rating.
- Call show_evidence_card whenever your reply refers to that evidence.
- Finish with final_answer holding exactly the reply to show them, nothing else."""

INSIGHT_INSTRUCTIONS = """You read a finished reflection conversation between a study participant and a guide about one moment of a
film they watched. Write down the one thing it showed about how this person remembers or feels, in their terms, for later
reflections to build on: plain, under 30 words, a hunch rather than a verdict, and only what the conversation supports.
Quote their own words as evidence. If nothing new came up, say so in the insight ("nothing new"). Finish with final_answer."""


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
    day = Day.load(req["pid"], req["date"])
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
        f"The moment's episode_id is {eid}. Reply now: use tools if you need them, then final_answer."])
    text, error, meta = _agent(run, read_tools(run, True) + app_tools + [final], model or build_model(req.get("model")),
                               (req.get("system") or "") + REPLY_RULES, task, C.AGENT_MAX_STEPS["reply"])
    if run.stop:
        return {"text": "", "stopped": run.stop, "error": None, **meta}
    if error is None and not isinstance(text, str):
        error = "no reply"
    return {"text": text if error is None else None, "error": error, **meta}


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


TASKS = {"plan": plan, "reply": reply, "insight": insight}
