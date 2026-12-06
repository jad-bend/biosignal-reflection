"""Segment a person-day into episodes with an LLM, one hour at a time (OpenAI Responses API).

Each hour's captions (Chinese, first person) and speech (English) are grouped into 30 s windows and
sent with the previous hour's last episode, so events that cross an hour can be continued. The model
returns English episodes: title "Activity · Place", a factual summary, place, people, category.
Results are cached per hour in interim/segments/, with token usage, so re-runs cost nothing.

Needs OPENAI_API_KEY. The model is OPENAI_MODEL or gpt-5.5, as in the reflection app.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from collections import defaultdict

from . import config as C
from .parse import captions, hhmmss, parse_hhmmss, transcript

PROMPT_VERSION = "1"

INSTRUCTIONS = """You turn one hour of first-person video annotations into the episodic memories of the camera wearer, {name}.

Input lines are 30-second windows: "C:" is what {name} is doing and seeing (Chinese, first person: 我 = {name}); "S:" is what was said (English translation, "Speaker: words").

Segment the hour into episodes: coherent events a person would remember as one thing, e.g. a planning meeting, assembling equipment, cooking lunch, a walk outside. Rules:
- Episodes are usually 10 to 45 minutes. Split when the activity, the place or the company clearly changes. Don't make episodes shorter than 5 minutes unless the hour's material ends.
- Cover every window that has material, in order, without overlaps. Times are HH:MM:SS within the windows given.
- title: "Activity · Place", 2 to 6 words before the dot, e.g. "Planning meeting · Living room". Plain English, sentence case.
- summary: one or two factual English sentences about what happened and who was involved, without a subject pronoun, e.g. "Morning meeting at the dining table with ...". Describe actions, not feelings: never say how anyone felt, never guess emotions, never judge.
- place: short, e.g. "Living room", "Kitchen", "Courtyard", "Supermarket".
- people: names of the people {name} is with or talking to (not {name}). Use names as written in the input.
- category: one of {categories}.
- continues_previous: true only for the first episode, and only if it continues the previous hour's last episode (given below) without a break."""

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["episodes"],
    "properties": {
        "episodes": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["start", "end", "title", "summary", "place", "people", "category", "continues_previous"],
                "properties": {
                    "start": {"type": "string", "description": "HH:MM:SS"},
                    "end": {"type": "string", "description": "HH:MM:SS"},
                    "title": {"type": "string"},
                    "summary": {"type": "string"},
                    "place": {"type": "string"},
                    "people": {"type": "array", "items": {"type": "string"}},
                    "category": {"type": "string", "enum": C.CATEGORIES},
                    "continues_previous": {"type": "boolean"},
                },
            },
        }
    },
}


def windows(person: str, day: str) -> dict[int, list[str]]:
    """hour -> lines "[HH:MM:SS] C: ... | S: ..." for each 30 s window with material."""
    cap, sp = defaultdict(list), defaultdict(list)
    for c in captions(person, day):
        cap[int(c["t0"] // C.WINDOW_S)].append(c["text"])
    for s in transcript(person, day):
        if s["en"]:
            sp[int(s["t0"] // C.WINDOW_S)].append(f"{s['speaker']}: {s['en']}")
    hours: dict[int, list[str]] = defaultdict(list)
    for w in sorted(set(cap) | set(sp)):
        c = "；".join(dict.fromkeys(cap[w]))[: C.MAX_CAPTION_CHARS]
        s = " / ".join(sp[w])[: C.MAX_SPEECH_CHARS]
        line = f"[{hhmmss(w * C.WINDOW_S)}]" + (f" C: {c}" if c else "") + (f" | S: {s}" if s else "")
        hours[w * C.WINDOW_S // 3600].append(line)
    return dict(hours)


def call_openai(instructions: str, text: str) -> tuple[dict, dict]:
    C.load_env()
    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        raise SystemExit("OPENAI_API_KEY is not set (environment or the repo's .env.local)")
    body = {
        "model": C.OPENAI_MODEL,
        "instructions": instructions,
        "input": [{"type": "message", "role": "user", "content": text}],
        "text": {"format": {"type": "json_schema", "name": "episodes", "schema": SCHEMA, "strict": True}},
        "max_output_tokens": 12000,
        "store": False,
    }
    if C.OPENAI_MODEL.startswith(("gpt-5", "gpt-6", "o")):
        body["reasoning"] = {"effort": "low"}
    req = urllib.request.Request("https://api.openai.com/v1/responses", data=json.dumps(body).encode(),
                                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=600) as r:
                res = json.loads(r.read())
            break
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503) and attempt < 3:
                time.sleep(10 * (attempt + 1))
                continue
            raise SystemExit(f"OpenAI API error {e.code}: {e.read().decode()[:400]}")
    out = "".join(c.get("text", "") for item in res.get("output", []) if item.get("type") == "message"
                  for c in item.get("content", []) if c.get("type") == "output_text")
    return json.loads(out), res.get("usage", {})


def run(person: str, day: str, name: str) -> list[dict]:
    """Episodes for the day: [{start_s, end_s, title, summary, place, people, category}], merged across hours."""
    cache = C.INTERIM / "segments"
    cache.mkdir(parents=True, exist_ok=True)
    instructions = INSTRUCTIONS.format(name=name, categories=", ".join(C.CATEGORIES))
    episodes: list[dict] = []
    for hour, lines in sorted(windows(person, day).items()):
        f = cache / f"{person}_{day}_{hour:02d}.json"
        hit = json.loads(f.read_text(encoding="utf-8")) if f.exists() else None
        if not hit or hit.get("prompt_version") != PROMPT_VERSION or hit.get("model") != C.OPENAI_MODEL:
            prev = episodes[-1] if episodes else None
            head = (f"Previous hour's last episode: {prev['title']} ({hhmmss(prev['start_s'])}–{hhmmss(prev['end_s'])})\n\n"
                    if prev else "This is the first hour of the day.\n\n")
            t = time.time()
            data, usage = call_openai(instructions, head + f"Hour {hour:02d}:00, {len(lines)} windows:\n" + "\n".join(lines))
            hit = {"prompt_version": PROMPT_VERSION, "model": C.OPENAI_MODEL, "usage": usage, "seconds": round(time.time() - t, 1), **data}
            f.write_text(json.dumps(hit, indent=1, ensure_ascii=False), encoding="utf-8")
            print(f"  hour {hour:02d}: {len(data['episodes'])} episodes, {usage.get('input_tokens')} in / {usage.get('output_tokens')} out tokens", flush=True)
        lo, hi = parse_hhmmss(lines[0][1:9]), parse_hhmmss(lines[-1][1:9]) + C.WINDOW_S
        for i, e in enumerate(sorted(hit["episodes"], key=lambda x: x["start"])):
            s, en = max(parse_hhmmss(e["start"]), lo), min(parse_hhmmss(e["end"]), hi)
            if episodes and s < episodes[-1]["end_s"]:
                s = episodes[-1]["end_s"]
            if en - s < 60:
                continue
            ep = {"start_s": s, "end_s": en, **{k: e[k] for k in ("title", "summary", "place", "people", "category")}}
            if i == 0 and e["continues_previous"] and episodes and s - episodes[-1]["end_s"] <= 120:
                last = episodes[-1]
                last["end_s"] = en
                last["people"] = list(dict.fromkeys(last["people"] + ep["people"]))
                continue
            episodes.append(ep)
    return episodes


def usage_total() -> dict:
    tot = {"input_tokens": 0, "output_tokens": 0, "calls": 0}
    for f in (C.INTERIM / "segments").glob("*.json"):
        u = json.loads(f.read_text(encoding="utf-8")).get("usage", {})
        tot["input_tokens"] += u.get("input_tokens", 0)
        tot["output_tokens"] += u.get("output_tokens", 0)
        tot["calls"] += 1
    return tot
