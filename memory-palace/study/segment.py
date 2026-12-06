"""Split a recording into episodes with a local LLM, from its frame descriptions and speech.

Small local models (4B) mostly return a whole recording as one episode when asked for boundaries
directly (tested on EgoLife: 1 of 7 gpt-5.5 boundaries). So this asks easier questions, in two steps:

1. Label: the recording is cut into 2.5-minute blocks; for each block the model gives an activity
   type (fixed list), the place and a short activity phrase.
2. Group: neighbouring blocks with the same activity type and place form an episode (a single odd
   block between two equal ones is smoothed over); episodes under MIN_EPISODE_S join a neighbour.
3. Describe: one call per episode for its title ("Activity · Place"), factual summary, people and
   category, from that episode's windows only.

A recording's start and end are hard boundaries (participants start a recording for one stretch of
their day). If the labelling fails, the recording is one episode; if that fails too, it is titled
"Recording · unknown place" for the researcher to fix in review.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import config as C
from .llm import chat_json

VERSION = "2"
BLOCK_S = 150  # 5 windows of 30 s

LABEL_INSTRUCTIONS = """You read a first-person recording from a study participant's camera glasses, cut into numbered blocks of 2.5 minutes.
In each block, "C:" lines describe a frame (what the participant sees) and "S:" lines are speech picked up nearby (speakers not identified).

For EVERY block, in order, give:
- type: what the participant is mainly doing, one of {categories}
- place: where, in 1 to 3 plain words, e.g. "kitchen", "supermarket", "street", "office". Use exactly the same words as an earlier block when it is the same place.
- activity: 2 to 5 words, e.g. "assembling a shelf", "eating lunch with friends"
Judge from the whole block. Describe actions only, never feelings."""

LABEL_SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["blocks"],
    "properties": {"blocks": {"type": "array", "items": {
        "type": "object", "additionalProperties": False, "required": ["block", "type", "place", "activity"],
        "properties": {"block": {"type": "integer"}, "type": {"type": "string", "enum": C.CATEGORIES},
                       "place": {"type": "string"}, "activity": {"type": "string"}}}}},
}

DESCRIBE_INSTRUCTIONS = """You describe one episode from a study participant's day, recorded by their camera glasses, as they might remember it.
Input lines are 30-second windows: "C:" describes a frame (what the participant sees); "S:" is speech picked up nearby (speakers not identified).

Give:
- title: "Activity · Place", 2 to 6 words before the dot, e.g. "Team meeting · Office". Plain English, sentence case.
- summary: one or two factual English sentences about what happened and who was involved, without a subject pronoun, e.g. "Lunch at a cafe with two friends, talking about weekend plans." Describe actions, not feelings: never say how anyone felt, never guess emotions, never judge.
- place: short, e.g. "Office", "Kitchen", "Supermarket".
- people: short descriptions of the people the participant is with or talking to, e.g. "a friend", "two coworkers", "a cashier". A name only if it is clearly said in the speech. Empty if alone.
- category: one of {categories}."""

DESCRIBE_SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["title", "summary", "place", "people", "category"],
    "properties": {"title": {"type": "string"}, "summary": {"type": "string"}, "place": {"type": "string"},
                   "people": {"type": "array", "items": {"type": "string"}}, "category": {"type": "string", "enum": C.CATEGORIES}},
}


def clock(meta: dict, tz: int):
    base = datetime.fromtimestamp(meta["start_unix"], timezone.utc) + timedelta(minutes=tz)
    midnight = base.replace(hour=0, minute=0, second=0, microsecond=0)
    off = (base - midnight).total_seconds()  # recording start, in seconds after local midnight

    def fmt(t: float) -> str:  # recording seconds -> local HH:MM:SS (can pass 24:00 for recordings over midnight)
        s = int(off + t)
        return f"{s // 3600:02d}:{s % 3600 // 60:02d}:{s % 60:02d}"

    def parse(s: str) -> float | None:
        try:
            h, m, sec = (int(x) for x in s.strip().split(":"))
        except ValueError:
            return None
        return h * 3600 + m * 60 + sec - off

    return fmt, parse


def windows(meta: dict, asr: dict, caps: dict, fmt) -> list[tuple[float, str]]:
    """(seconds from the recording start, "[HH:MM:SS] C: … | S: …") for each 30 s window with material."""
    cap, sp = {}, defaultdict(list)
    for t, text in caps.get("items", {}).items():
        cap[int(float(t) // C.WINDOW_S)] = text
    for s in asr.get("segments", []):
        sp[int(s["t0"] // C.WINDOW_S)].append(s.get("en") or s["text"])
    n = max(1, int(meta["duration_s"] // C.WINDOW_S) + 1)
    out = []
    for w in range(n):
        c = cap.get(w, "")[: C.MAX_CAPTION_CHARS]
        s = " / ".join(sp[w])[: C.MAX_SPEECH_CHARS]
        if c or s:
            out.append((w * C.WINDOW_S, f"[{fmt(w * C.WINDOW_S)}]" + (f" C: {c}" if c else "") + (f" | S: {s}" if s else "")))
    return out


def _norm(place: str) -> str:
    p = re.sub(r"[^a-z ]", "", place.lower())
    p = re.sub(r"\b(the|a|an|at|in|inside|outside|participants?|own)\b", " ", p)
    return " ".join(p.split())


def group(labels: list[dict], n_blocks: int) -> list[tuple[int, int]]:
    """Block labels -> [(first block, last block + 1)] runs of the same type and place."""
    keys = [None] * n_blocks
    for b in labels:
        if 0 <= b.get("block", -1) < n_blocks:
            keys[b["block"]] = (b["type"], _norm(b["place"]))
    for i in range(n_blocks):  # unlabelled blocks take the previous block's label
        if keys[i] is None:
            keys[i] = keys[i - 1] if i else next((k for k in keys if k), ("home", ""))
    for i in range(1, n_blocks - 1):  # one odd block between two equal ones is noise
        if keys[i - 1] == keys[i + 1] != keys[i]:
            keys[i] = keys[i - 1]
    runs, start = [], 0
    for i in range(1, n_blocks + 1):
        if i == n_blocks or keys[i] != keys[start]:
            runs.append((start, i))
            start = i
    return runs


def tidy(eps: list[dict], duration: float) -> list[dict]:
    """Clamp to the recording, close gaps, merge episodes shorter than MIN_EPISODE_S into a neighbour."""
    eps = sorted((e for e in eps if e["end_s"] > e["start_s"]), key=lambda e: e["start_s"])
    if not eps:
        return []
    eps[0]["start_s"] = 0.0
    for a, b in zip(eps, eps[1:]):
        b["start_s"] = max(b["start_s"], a["start_s"] + 1)
        a["end_s"] = b["start_s"]
    eps[-1]["end_s"] = duration
    eps = [e for e in eps if e["end_s"] > e["start_s"]]
    length = lambda e: e["end_s"] - e["start_s"]  # noqa: E731
    while len(eps) > 1:
        i = min(range(len(eps)), key=lambda k: length(eps[k]))
        if length(eps[i]) >= C.MIN_EPISODE_S:
            break
        # merge into the shorter neighbour; the longer of the two keeps its description
        j = i - 1 if i == len(eps) - 1 or (i > 0 and length(eps[i - 1]) <= length(eps[i + 1])) else i + 1
        keep, drop = (eps[j], eps[i]) if length(eps[j]) >= length(eps[i]) else (eps[i], eps[j])
        keep["start_s"], keep["end_s"] = min(keep["start_s"], drop["start_s"]), max(keep["end_s"], drop["end_s"])
        keep["people"] = list(dict.fromkeys(keep.get("people", []) + drop.get("people", [])))
        eps.remove(drop)
    return eps


def fallback(meta: dict, caps: dict) -> list[dict]:
    first = next(iter(caps.get("items", {}).values()), "")
    return [{"start_s": 0.0, "end_s": meta["duration_s"], "title": "Recording · unknown place",
             "summary": first or "Recording without descriptions.", "place": "", "people": [], "category": "home",
             "needs_review": True}]


def label(lines: list[tuple[float, str]], n_blocks: int, calls: list) -> list[dict]:
    """Step 1, at most 24 blocks (60 min) per call."""
    system = LABEL_INSTRUCTIONS.format(categories=", ".join(C.CATEGORIES))
    out: list[dict] = []
    per = 24
    for first in range(0, n_blocks, per):
        text = []
        for b in range(first, min(first + per, n_blocks)):
            inside = [ln for t, ln in lines if b * BLOCK_S <= t < (b + 1) * BLOCK_S]
            text.append(f"Block {b}:\n" + ("\n".join(inside) if inside else "(nothing recorded)"))
        try:
            data, usage = chat_json(C.LLM_MODEL, system, "\n\n".join(text), LABEL_SCHEMA)
        except json.JSONDecodeError:
            continue
        calls.append(usage | {"step": "label"})
        out += [b for b in data.get("blocks", []) if first <= b.get("block", -1) < first + per]
    return out


def describe(lines: list[tuple[float, str]], s0: float, s1: float, calls: list) -> dict | None:
    """Step 3: one episode's title, summary, place, people and category."""
    inside = [ln for t, ln in lines if s0 <= t < s1]
    if len(inside) > 90:  # keep the call small: an even sample of the windows
        inside = inside[:: len(inside) // 90 + 1]
    try:
        data, usage = chat_json(C.LLM_MODEL, DESCRIBE_INSTRUCTIONS.format(categories=", ".join(C.CATEGORIES)),
                                "\n".join(inside) or "(nothing recorded)", DESCRIBE_SCHEMA)
    except json.JSONDecodeError:
        return None
    calls.append(usage | {"step": "describe"})
    return data


def run(rec: Path, meta: dict, asr: dict, caps: dict, tz: int) -> list[dict]:
    f = rec / "episodes.json"
    old = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    same = old.get("model") == C.LLM_MODEL and old.get("version") == VERSION and old.get("tz") == tz
    if same and old.get("min_episode_s") == C.MIN_EPISODE_S:
        return old["episodes"]
    fmt, _ = clock(meta, tz)
    lines = windows(meta, asr, caps, fmt)
    duration = meta["duration_s"]
    n_blocks = max(1, int(-(-duration // BLOCK_S)))
    calls: list = []
    labels = old["labels"] if same and old.get("labels") else label(lines, n_blocks, calls)  # the labels don't depend on grouping
    runs = group(labels, n_blocks) if labels else [(0, n_blocks)]
    spans = tidy([{"start_s": float(a * BLOCK_S), "end_s": float(min(b * BLOCK_S, duration)), "people": []} for a, b in runs], duration)
    eps = []
    for sp in spans:
        d = describe(lines, sp["start_s"], sp["end_s"], calls)
        if d is None:
            eps.append(fallback({"duration_s": duration}, caps)[0] | {"start_s": sp["start_s"], "end_s": sp["end_s"]})
        else:
            eps.append({"start_s": sp["start_s"], "end_s": sp["end_s"], **d})
    if not eps:
        eps = fallback(meta, caps)
    hit = {"model": C.LLM_MODEL, "version": VERSION, "tz": tz, "min_episode_s": C.MIN_EPISODE_S, "calls": calls,
           "labels": labels, "episodes": eps}
    f.write_text(json.dumps(hit, indent=1, ensure_ascii=False), encoding="utf-8")
    return eps
